import { randomUUID } from 'node:crypto';
import {
  RELAY_ACK_BYTES,
  RELAY_ACK_DELAY_MS,
  RELAY_ACK_FRAMES,
  RELAY_FRAME,
  type RelayFrame,
} from '@kiturone/kapibala-protocol/relay';
import { isRelayRouteId, isRelayUrl } from '@kiturone/kapibala-protocol/remote';
import type { RelaySocketFactory, RelayTransportSocket } from './relay-host.js';

import { RelaySendWindow } from '@kiturone/kapibala-protocol/relay';

const CONNECT_TIMEOUT_MS = 10_000;
const SOCKET_OPEN = 1;

/** 供 `RemoteHostClient` 消费的最小二进制套接字接口，与直连 WebSocket 同构。 */
export interface ClientBinarySocket {
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'close' | 'error', listener: (event: unknown) => void): void;
}

/** 访问端只能传递路由信息和密文字节回调，不能持有主机密钥。 */
export interface OpenRelaySocketOptions {
  readonly relayUrl: string;
  readonly routeId: string;
  readonly push: (frame: Uint8Array) => void;
  readonly socketFactory?: RelaySocketFactory;
}

/**
 * 打开一条经过自部署 Relay `/v1/connect/<routeId>` 的访问端加密通道。
 *
 * 前置约束：
 * - 访问端零配置：升级请求不携带任何令牌，授权由端点 Noise 握手与主机设备授权完成；
 * - 所有发往主机的二进制载荷均按 `<= 45 KiB` 分片后 Base64 封装为 `d: 'c'` 数据帧，
 *   并在收到主机帧后按协议阈值批量回报 `credit` 释放转发额度。
 *
 * 失败边界：连接超时、主机离线或非法参数一律抛固定错误码，调用方无需感知 Relay 帧细节。
 */
export async function openRelaySocket(
  options: OpenRelaySocketOptions,
): Promise<ClientBinarySocket> {
  if (!isRelayUrl(options.relayUrl) || !isRelayRouteId(options.routeId)) {
    throw new Error('HOST_UNAVAILABLE');
  }

  const url = `${options.relayUrl}/v1/connect/${options.routeId}`;
  const socket = createClientSocket(url, options.socketFactory);
  const childId = randomUUID();
  const closeListeners: Array<(event: unknown) => void> = [];
  const errorListeners: Array<(event: unknown) => void> = [];
  let closed = false;
  let pendingAckBytes = 0;
  let pendingAckFrames = 0;
  let ackTimer: ReturnType<typeof setTimeout> | undefined;

  const sendFrame = (frame: RelayFrame): void => {
    if (closed || socket.readyState !== SOCKET_OPEN) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      // 底层关闭时由 close 事件收敛。
    }
  };

  const flushCredit = (): void => {
    if (ackTimer) {
      clearTimeout(ackTimer);
      ackTimer = undefined;
    }
    if (pendingAckFrames === 0 && pendingAckBytes === 0) return;
    const bytes = pendingAckBytes;
    const frames = pendingAckFrames;
    pendingAckBytes = 0;
    pendingAckFrames = 0;
    sendFrame({ t: 'credit', childId, bytes, frames });
  };

  const emitClose = (reason?: string): void => {
    if (closed) return;
    closed = true;
    sendWindow.close();
    if (ackTimer) {
      clearTimeout(ackTimer);
      ackTimer = undefined;
    }
    for (const listener of [...closeListeners]) listener({ reason });
  };

  const sendWindow = new RelaySendWindow((payload) =>
    sendFrame({ t: 'data', childId, d: 'c', payload }),
  );

  socket.addEventListener('message', (event) => {
    if (closed) return;
    const raw = (event as { data?: unknown }).data;
    if (typeof raw !== 'string') return;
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
        options.push(new Uint8Array(Buffer.from(frame.data.payload, 'base64')));
        pendingAckBytes += frame.data.payload.length;
        pendingAckFrames += 1;
        if (pendingAckFrames >= RELAY_ACK_FRAMES || pendingAckBytes >= RELAY_ACK_BYTES) {
          flushCredit();
        } else if (!ackTimer) {
          ackTimer = setTimeout(flushCredit, RELAY_ACK_DELAY_MS);
          ackTimer.unref?.();
        }
        return;
      }
      case 'close':
        if (frame.data.childId === childId) {
          emitClose(frame.data.reason);
          try {
            socket.close(1000, frame.data.reason);
          } catch {
            // 已关闭时忽略。
          }
        }
        return;
      case 'credit':
        if (frame.data.childId === childId) sendWindow.ack(frame.data.bytes, frame.data.frames);
        return;
      case 'ping':
        sendFrame({ t: 'pong', at: frame.data.at });
        return;
      default:
        return;
    }
  });

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        socket.close(1000, 'CONNECT_TIMEOUT');
      } catch {
        // 忽略。
      }
      reject(new Error('HOST_UNAVAILABLE'));
    }, CONNECT_TIMEOUT_MS);
    timer.unref?.();

    socket.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    });
    socket.addEventListener('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('HOST_UNAVAILABLE'));
    });
    socket.addEventListener('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('HOST_UNAVAILABLE'));
    });
  });

  if (socket.readyState !== SOCKET_OPEN) throw new Error('HOST_UNAVAILABLE');

  socket.addEventListener('close', () => emitClose('TRANSPORT_CLOSED'));
  socket.addEventListener('error', (event) => {
    for (const listener of [...errorListeners]) listener(event);
  });

  return {
    send(frame: Uint8Array) {
      if (closed || socket.readyState !== SOCKET_OPEN) return;
      if (!sendWindow.send(frame)) {
        sendFrame({ t: 'close', childId, reason: 'BACKPRESSURE' });
        emitClose('BACKPRESSURE');
        try {
          socket.close(1000, 'BACKPRESSURE');
        } catch {
          // 已关闭时忽略。
        }
      }
    },
    close(_code?: number, reason?: string) {
      if (closed) return;
      flushCredit();
      sendWindow.close();
      sendFrame({ t: 'close', childId, reason: 'CLIENT_GONE' });
      closed = true;
      try {
        socket.close(1000, reason ?? 'CLIENT_CLOSED');
      } catch {
        // 关闭幂等。
      }
    },
    addEventListener(type: 'close' | 'error', listener: (event: unknown) => void) {
      if (type === 'close') closeListeners.push(listener);
      else errorListeners.push(listener);
    },
  };
}

function createClientSocket(url: string, factory?: RelaySocketFactory): RelayTransportSocket {
  if (factory) return factory(url);
  const Constructor = (
    globalThis as {
      WebSocket?: new (url: string) => RelayTransportSocket;
    }
  ).WebSocket;
  if (!Constructor) throw new Error('TRANSPORT_UNAVAILABLE');
  return new Constructor(url);
}
