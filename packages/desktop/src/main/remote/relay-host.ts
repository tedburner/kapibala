import {
  RELAY_CONTRACT_VERSION,
  RELAY_FRAME,
  RELAY_REGISTER_MS,
  type RelayFrame,
} from '@kiturone/kapibala-protocol/relay';
import { normalizeRelayUrl } from '@kiturone/kapibala-protocol/remote';
import type { RemoteRelayProbeResult, RemoteRelayState } from '../../shared/remote-contracts.js';
import type { WebSocketLike } from './websocket.js';

import { RelaySendWindow } from '@kiturone/kapibala-protocol/relay';

const PING_INTERVAL_MS = 25_000;
const INITIAL_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;
const PROBE_TIMEOUT_MS = 6_000;
const SOCKET_OPEN = 1;

/** 供 Relay 主机与客户端共用的最小文本 WebSocket 形状。 */
export interface RelayTransportSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

/** 测试可注入进程内套接字，生产连接不通过 URL 传输凭据。 */
export type RelaySocketFactory = (
  url: string,
  options?: { readonly headers?: Record<string, string> },
) => RelayTransportSocket;

/** 带阶段上报能力的虚拟子连接；主机侧握手推进时通知 Relay 切换槽位。 */
export interface RelayVirtualSocket extends WebSocketLike {
  setPhase(phase: 'handshake' | 'pairing' | 'authorized'): void;
}

/** 主进程提供同源密钥及状态回调，错误只回传固定码。 */
export interface RelayHostTunnelOptions {
  readonly relayUrl: string;
  readonly routeId: string;
  readonly token: string;
  readonly onConnection: (socket: RelayVirtualSocket) => void;
  readonly onState: (state: RemoteRelayState, error?: string) => void;
  readonly socketFactory?: RelaySocketFactory;
}

/**
 * 主机侧出站 Relay 隧道：
 * 主动向自部署 Worker `/v1/host/<routeId>` 建连并在首帧提交 `RELAY_TOKEN` 完成注册，
 * 将收到的每个 `childId` 复用为独立的 `RelayVirtualSocket` 交给 `RemoteAccessService` 处理。
 *
 * 失败边界：
 * - 凭据或策略错误（`BAD_TOKEN` / `HOST_CONFLICT` / `UNAVAILABLE`）立即停止重连并上报固定原因；
 * - 临时断网按指数退避自动重连（1s → 30s），断开时同步关闭全部在途子连接避免半死会话。
 */
export class RelayHostTunnel {
  private socket?: RelayTransportSocket;
  private deadline?: ReturnType<typeof setTimeout>;
  private registered = false;
  private lastPing?: number;
  private pingTimer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectDelay = INITIAL_RECONNECT_MS;
  private stopped = false;
  private readonly children = new Map<string, ChildConnection>();

  constructor(private readonly options: RelayHostTunnelOptions) {}

  /** 启动主机隧道连接；幂等。 */
  start(): void {
    if (this.stopped || this.socket) return;
    this.connect();
  }

  /** 主动关闭隧道与全部子连接，停止后续重连。 */
  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimers();
    this.dropAllChildren('HOST_GONE');
    try {
      this.socket?.close(1000, 'HOST_STOPPED');
    } catch {
      // 关闭幂等。
    }
    this.socket = undefined;
    this.options.onState('disabled');
  }

  private connect(): void {
    if (this.stopped) return;
    this.options.onState('connecting');
    const url = `${this.options.relayUrl}/v1/host/${this.options.routeId}`;
    let socket: RelayTransportSocket;
    try {
      socket = this.createSocket(url);
    } catch {
      this.options.onState('error', 'TRANSPORT_UNAVAILABLE');
      return;
    }
    this.socket = socket;
    this.registered = false;
    this.armDeadline(socket, RELAY_REGISTER_MS, 'RELAY_UNREACHABLE');

    socket.addEventListener('open', () => {
      if (this.stopped || this.socket !== socket) {
        socket.close(1000, 'STALE');
        return;
      }
      this.armDeadline(socket, RELAY_REGISTER_MS, 'REGISTER_TIMEOUT');
      this.sendFrame({
        t: 'register',
        v: RELAY_CONTRACT_VERSION,
        routeId: this.options.routeId,
        token: this.options.token,
      });
    });

    socket.addEventListener('message', (event) => {
      if (this.stopped || this.socket !== socket) return;
      const raw = (event as { data?: unknown }).data;
      if (typeof raw !== 'string') return;
      this.handleMessage(socket, raw);
    });

    socket.addEventListener('close', (event) => {
      if (this.socket !== socket) return;
      const reason =
        typeof (event as { reason?: unknown }).reason === 'string'
          ? (event as { reason: string }).reason
          : '';
      const terminal =
        reason === 'BAD_TOKEN' || reason === 'HOST_CONFLICT' || reason === 'UNAVAILABLE';
      this.disconnect(
        socket,
        terminal ? reason : this.registered ? 'TRANSPORT_CLOSED' : 'RELAY_UNREACHABLE',
        !terminal,
      );
    });

    socket.addEventListener('error', () => {
      // 给紧随其后的 close 机会携带固定策略错误；没有 close 时由期限回收。
      if (this.socket === socket) this.armDeadline(socket, 1000, 'TRANSPORT_CLOSED');
    });
  }

  /** 先摘除旧实例再关闭，迟到的事件不得影响新隧道或重复发起重连。 */
  private disconnect(socket: RelayTransportSocket, reason: string, retry: boolean): void {
    if (this.stopped || this.socket !== socket) return;
    this.socket = undefined;
    this.clearTimers();
    this.dropAllChildren('HOST_GONE');
    try {
      socket.close(1000, reason);
    } catch {
      // 连接可能已经关闭。
    }
    this.options.onState('error', reason);
    if (retry) this.scheduleReconnect();
  }

  /** 建连、注册与存活分别计时，单向发送成功不延长接收期限。 */
  private armDeadline(socket: RelayTransportSocket, ms: number, reason: string): void {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.disconnect(socket, reason, true), ms);
    this.deadline.unref?.();
  }

  private handleMessage(socket: RelayTransportSocket, raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const frame = RELAY_FRAME.safeParse(parsed);
    if (!frame.success) return;
    if (!this.registered) {
      if (frame.data.t !== 'registered') return;
      this.registered = true;
      this.reconnectDelay = INITIAL_RECONNECT_MS;
      this.armDeadline(socket, 3 * PING_INTERVAL_MS, 'HEARTBEAT_TIMEOUT');
      this.startPing();
      this.options.onState('connected');
      return;
    }
    switch (frame.data.t) {
      case 'pong':
        if (frame.data.at === this.lastPing) {
          this.lastPing = undefined;
          this.armDeadline(socket, 3 * PING_INTERVAL_MS, 'HEARTBEAT_TIMEOUT');
        }
        return;
      case 'credit':
        this.children.get(frame.data.childId)?.window.ack(frame.data.bytes, frame.data.frames);
        return;
      case 'data': {
        if (frame.data.d !== 'c') return;
        const { childId } = frame.data;
        const bytes = new Uint8Array(Buffer.from(frame.data.payload, 'base64'));
        let child = this.children.get(childId);
        if (!child) {
          child = new ChildConnection(
            childId,
            new RelaySendWindow((payload) =>
              this.sendFrame({ t: 'data', childId, d: 'h', payload }),
            ),
            (phase) => this.sendFrame({ t: 'phase', childId, phase }),
            (reason) => this.closeChildFromHost(childId, reason),
          );
          this.children.set(childId, child);
          this.options.onConnection(child);
        }
        child.deliver(bytes);
        return;
      }
      case 'close': {
        const child = this.children.get(frame.data.childId);
        if (!child) return;
        this.children.delete(frame.data.childId);
        child.terminate(frame.data.reason);
        return;
      }
      case 'ping':
        this.sendFrame({ t: 'pong', at: frame.data.at });
        return;
      default:
        return;
    }
  }

  private closeChildFromHost(childId: string, reason: string): void {
    const child = this.children.get(childId);
    if (!child) return;
    this.children.delete(childId);
    const mapped =
      reason === 'BACKPRESSURE'
        ? reason
        : reason === 'REMOTE_DISABLED' || reason === 'SERVICE_STOPPED'
          ? 'HOST_GONE'
          : 'HOST_REJECTED';
    this.sendFrame({ t: 'close', childId, reason: mapped });
  }

  private dropAllChildren(reason: string): void {
    for (const child of [...this.children.values()]) child.terminate(reason);
    this.children.clear();
  }

  private sendFrame(frame: RelayFrame): void {
    if (!this.socket || this.socket.readyState !== SOCKET_OPEN) return;
    try {
      this.socket.send(JSON.stringify(frame));
    } catch {
      this.disconnect(this.socket, 'TRANSPORT_CLOSED', true);
    }
  }

  private startPing(): void {
    this.clearPing();
    this.pingTimer = setInterval(() => {
      this.lastPing = Date.now();
      this.sendFrame({ t: 'ping', at: this.lastPing });
    }, PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private clearPing(): void {
    if (!this.pingTimer) return;
    clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }

  private clearTimers(): void {
    clearTimeout(this.deadline);
    this.lastPing = undefined;
    this.clearPing();
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private createSocket(url: string): RelayTransportSocket {
    if (this.options.socketFactory) return this.options.socketFactory(url);
    const Constructor = (
      globalThis as {
        WebSocket?: new (
          url: string,
          options?: { headers?: Record<string, string> },
        ) => RelayTransportSocket;
      }
    ).WebSocket;
    if (!Constructor) throw new Error('TRANSPORT_UNAVAILABLE');
    return new Constructor(url);
  }
}

class ChildConnection implements RelayVirtualSocket {
  readonly remoteAddress = 'relay';
  private byteListeners: Array<(bytes: Uint8Array) => void> = [];
  private closeListeners: Array<(reason: string) => void> = [];
  private closed = false;

  constructor(
    readonly childId: string,
    readonly window: RelaySendWindow,
    private readonly onPhase: (phase: 'handshake' | 'pairing' | 'authorized') => void,
    private readonly onHostClose: (reason: string) => void,
  ) {}

  /** 子连接各自按在途额度限流，禁止慢设备挤占其他连接的预算。 */
  bufferedBytes() {
    return this.window.bufferedBytes;
  }
  canAccept(bytes: number) {
    return !this.closed && this.window.canAccept(bytes);
  }
  onDrain(listener: () => void) {
    return this.window.onDrain(listener);
  }
  send(frame: Uint8Array): void {
    if (this.closed) return;
    if (!this.window.send(frame)) this.close('BACKPRESSURE');
  }

  onBytes(listener: (bytes: Uint8Array) => void): void {
    this.byteListeners.push(listener);
  }

  onClose(listener: (reason: string) => void): void {
    this.closeListeners.push(listener);
  }

  setPhase(phase: 'handshake' | 'pairing' | 'authorized'): void {
    if (this.closed) return;
    this.onPhase(phase);
  }

  close(reason = 'HOST_REJECTED'): void {
    if (this.closed) return;
    this.closed = true;
    this.onHostClose(reason);
    this.emitClose(reason);
  }

  deliver(bytes: Uint8Array): void {
    if (this.closed) return;
    for (const listener of [...this.byteListeners]) listener(bytes);
  }

  terminate(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.emitClose(reason);
  }

  private emitClose(reason: string): void {
    this.window.close();
    const listeners = this.closeListeners;
    this.byteListeners = [];
    this.closeListeners = [];
    for (const listener of listeners) listener(reason);
  }
}

/**
 * 探测自部署 Relay 的 `GET /healthz` 存活与协议版本。
 * 前置约束：只请求规范化后的 `https://<host>/healthz`，绝不携带任何凭据或路由 ID。
 */
export async function probeRelayHealth(rawUrl: string): Promise<RemoteRelayProbeResult> {
  const normalized = normalizeRelayUrl(rawUrl);
  if (!normalized) return { ok: false, error: 'INVALID_RELAY_URL' };
  const healthUrl = `https://${normalized.slice('wss://'.length)}/healthz`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetch(healthUrl, {
      method: 'GET',
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return { ok: false, error: `HTTP_${response.status}` };
    const body = (await response.json()) as { status?: unknown; version?: unknown };
    if (body?.status === 'ok' && body?.version === RELAY_CONTRACT_VERSION) {
      return { ok: true, version: RELAY_CONTRACT_VERSION };
    }
    return { ok: false, error: 'UNEXPECTED_RESPONSE' };
  } catch {
    return { ok: false, error: 'RELAY_UNREACHABLE' };
  } finally {
    clearTimeout(timer);
  }
}
