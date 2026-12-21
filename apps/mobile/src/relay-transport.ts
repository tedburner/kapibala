import { NormalizedTransportError, type TransportErrorCode } from '@kiturone/kapibala-client';
import { fromBase64 } from '@kiturone/kapibala-protocol';
import {
  RELAY_ACK_BYTES,
  RELAY_ACK_DELAY_MS,
  RELAY_ACK_FRAMES,
  RELAY_FRAME,
  type RelayFrame,
  RelaySendWindow,
} from '@kiturone/kapibala-protocol/relay';
import { isRelayRouteId, isRelayUrl } from '@kiturone/kapibala-protocol/remote';
import { randomUUID } from 'expo-crypto';
import { type MobileWssSocket, openMobileWssSocket } from './native-wss';

/** 移动端 Relay 二进制流句柄（与直连 Noise 通道同构）。 */
export interface MobileRelayChannel {
  send(frame: Uint8Array): void;
  bufferedBytes(): number;
  canAccept(estimatedBytes: number): boolean;
  onDrain(listener: () => void): () => void;
  onClose(listener: (code: TransportErrorCode) => void): () => void;
  close(): void;
}

/**
 * 打开移动端经过自部署 Relay `/v1/connect/<routeId>` 的纯字节加密通道。
 *
 * 前置约束：
 * - 零 `Buffer` 依赖，复用 `@kiturone/kapibala-protocol/relay` 的 `RelaySendWindow`；
 * - 移动端仅以访问端身份建连，严禁携带主机注册密钥；
 * - 收到 Relay `close(HOST_GONE)` 映射为白名单错误码 `host_offline`，供多线路选路器回退。
 */
export async function openMobileRelayChannel(options: {
  readonly relayUrl: string;
  readonly routeId: string;
  readonly timeoutMs: number;
  readonly onFrame: (ciphertext: Uint8Array) => void;
  readonly openSocket?: (url: string, timeoutMs: number) => Promise<MobileWssSocket>;
}): Promise<MobileRelayChannel> {
  if (!isRelayUrl(options.relayUrl) || !isRelayRouteId(options.routeId)) {
    throw new NormalizedTransportError('wss_handshake_unknown');
  }

  const endpoint = `${options.relayUrl}/v1/connect/${options.routeId}`;
  const socket = await (options.openSocket ?? openMobileWssSocket)(endpoint, options.timeoutMs);
  const childId = randomUUID();
  const closeListeners = new Set<(code: TransportErrorCode) => void>();
  let closed = false;
  let closedCode: TransportErrorCode | null = null;
  let pendingAckBytes = 0;
  let pendingAckFrames = 0;
  let ackTimer: ReturnType<typeof setTimeout> | null = null;

  const sendFrame = (frame: RelayFrame): void => {
    if (closed) return;
    socket.sendText(JSON.stringify(frame));
  };

  const flushCredit = (): void => {
    if (ackTimer) {
      clearTimeout(ackTimer);
      ackTimer = null;
    }
    if (pendingAckBytes === 0 && pendingAckFrames === 0) return;
    const bytes = pendingAckBytes;
    const frames = pendingAckFrames;
    pendingAckBytes = 0;
    pendingAckFrames = 0;
    sendFrame({ t: 'credit', childId, bytes, frames });
  };

  const sendWindow = new RelaySendWindow((payload) => {
    sendFrame({ t: 'data', childId, d: 'c', payload });
  });

  const finish = (code: TransportErrorCode): void => {
    if (closed) return;
    closed = true;
    closedCode = code;
    sendWindow.close();
    if (ackTimer) {
      clearTimeout(ackTimer);
      ackTimer = null;
    }
    for (const listener of [...closeListeners]) listener(code);
    closeListeners.clear();
  };

  socket.onText((raw) => {
    if (closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const frame = RELAY_FRAME.safeParse(parsed);
    if (!frame.success) return;

    switch (frame.data.t) {
      case 'data': {
        if (frame.data.d !== 'h' || frame.data.childId !== childId) return;
        let decoded: Uint8Array;
        try {
          decoded = fromBase64(frame.data.payload);
        } catch {
          socket.close();
          finish('transport_closed');
          return;
        }
        options.onFrame(decoded);
        pendingAckBytes += frame.data.payload.length;
        pendingAckFrames += 1;
        if (pendingAckFrames >= RELAY_ACK_FRAMES || pendingAckBytes >= RELAY_ACK_BYTES) {
          flushCredit();
        } else if (!ackTimer) {
          ackTimer = setTimeout(flushCredit, RELAY_ACK_DELAY_MS);
        }
        return;
      }
      case 'credit': {
        if (frame.data.childId !== childId) return;
        sendWindow.ack(frame.data.bytes, frame.data.frames);
        return;
      }
      case 'close': {
        if (frame.data.childId !== childId) return;
        const code: TransportErrorCode =
          frame.data.reason === 'HOST_GONE' ? 'host_offline' : 'transport_closed';
        socket.close();
        finish(code);
        return;
      }
      case 'ping': {
        sendFrame({ t: 'pong', at: frame.data.at });
        return;
      }
      default:
        return;
    }
  });

  socket.onClose((code) => {
    finish(code);
  });

  return {
    send(frame) {
      if (closed) return;
      if (!sendWindow.send(frame)) {
        sendFrame({ t: 'close', childId, reason: 'BACKPRESSURE' });
        socket.close();
        finish('transport_closed');
      }
    },
    bufferedBytes() {
      return sendWindow.bufferedBytes;
    },
    canAccept(estimatedBytes) {
      return sendWindow.canAccept(estimatedBytes);
    },
    onDrain(listener) {
      return sendWindow.onDrain(listener);
    },
    onClose(listener) {
      if (closed && closedCode) {
        const code = closedCode;
        queueMicrotask(() => listener(code));
        return () => {};
      }
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      if (closed) return;
      sendFrame({ t: 'close', childId, reason: 'CLIENT_GONE' });
      socket.close();
      finish('transport_closed');
    },
  };
}
