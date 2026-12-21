import {
  NormalizedTransportError,
  ROUTE_DIAL_TIMEOUT_MS,
  type RouteTarget,
  type TransportErrorCode,
  classifyTransportFailure,
  higherPriorityTargets,
  orderedRemoteTargets,
} from '@kiturone/kapibala-client';
import {
  type ByteStream,
  RecordParser,
  type SecureChannel,
  initiateChannel,
  readAuthorizationResult,
} from '@kiturone/kapibala-protocol/noise';
import type { TimelineSubscribeResult } from '@kiturone/kapibala-protocol/remote';
import {
  HostRoutesSnapshot,
  InboundQueue,
  REMOTE_EVENTS,
  REMOTE_LIMITS,
  RemotePeer,
  type RemoteWire,
  isPrivateIpv4,
  isRelayUrl,
  isRemoteUrl,
  isTailnetUrl,
} from '@kiturone/kapibala-protocol/remote';
import * as Crypto from 'expo-crypto';
import { Platform } from 'react-native';
import { verifyHandoff } from '../../../packages/client/src/route-handoff';
import { AndroidLanSocket } from './android-lan';
import { openMobileWssSocket } from './native-wss';
import { openMobileRelayChannel } from './relay-transport';

/** 移动端连接阶段；`pairing` 表示主机正在等其本机用户确认。 */
export type LinkPhase = 'connecting' | 'pairing' | 'connected' | 'failed';

/** 人工确认预算之外的宽限；与桌面访问端保持一致。 */
const PAIRING_SLACK_MS = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;

export interface HostLinkOptions {
  readonly url: string;
  readonly routes?: HostRoutesSnapshot;
  readonly hostStaticKey: Uint8Array;
  readonly deviceSecretKey: Uint8Array;
  readonly deviceName: string;
  readonly invitationCode?: Uint8Array;
  readonly onPhase: (phase: LinkPhase, reason?: string) => void;
  readonly onEvent: (
    method: string,
    subscriptionId: string | null,
    params: unknown,
    seq?: number | null,
  ) => void;
  readonly onRoutesUpdated?: (routes: HostRoutesSnapshot) => void;
}

interface ActiveTransport {
  readonly kind: RouteTarget['kind'];
  send(frame: Uint8Array): void;
  bufferedBytes?: () => number;
  canAccept?: (bytes: number) => boolean;
  onDrain?: (listener: () => void) => () => void;
  close(): void;
}

/**
 * 移动端到一台主机的多线路加密连接（支持 LAN / Tailscale 原生 WSS / 自部署 Relay）。
 *
 * 前置约束：
 * - 按 `LAN > Tailscale > Relay` 依次尝试已配置线路，复用共享 `classifyTransportFailure` 决策：
 *   明确网络故障回退下一线路，TLS 证书异常/公钥不匹配/版本不兼容/未知 WSS 握手错误立即熔断；
 * - 认证后接收 `routes.updated` 并回调上层持久化最新路由快照。
 */
export class HostLink {
  private transport?: ActiveTransport;
  private peer?: RemotePeer;
  private readonly inbound = new InboundQueue(() => this.fail('PAYLOAD_TOO_LARGE'));
  private phase: LinkPhase = 'connecting';
  private reason: string | undefined;
  private activeRouteKind?: RouteTarget['kind'];
  private requests = 0;
  private revision = 0;
  private legacyAttach = false;

  /** 旧宿主的严格参数校验会拒绝新字段。仅在明确拒绝参数时降级，断线或权限变化不得重试。 */
  async attachSession(workspaceId: string, conversationId: string) {
    const params = { workspaceId, conversationId };
    if (!this.legacyAttach) {
      try {
        return await this.request('session.attach', { ...params, withTimeline: true });
      } catch (error) {
        if (codeOf(error, '') !== 'INVALID_REQUEST') throw error;
        this.legacyAttach = true;
      }
    }
    return this.request('session.attach', params);
  }
  private attached?: {
    workspaceId: string;
    conversationId: string;
    sessionEpoch: number;
    subscriptionId: string;
  };
  private cursor?: TimelineSubscribeResult;
  private live = false;

  /** 只有活跃订阅已追平且探测期间无其他读写或推送，候选才可替换当前连接。 */
  async prepareHandoff(next: HostLink) {
    if (!this.canSwitchRoute || !next.canSwitchRoute) return false;
    if (!this.attached) return true;
    if (!this.cursor || !this.live || !this.peer) return false;
    const before = this.revision;
    return (
      (await verifyHandoff(this.peer, next, this.attached, this.cursor)) &&
      this.revision === before &&
      this.canSwitchRoute
    );
  }
  private finished = false;
  private connecting?: Promise<void>;

  constructor(private readonly options: HostLinkOptions) {}

  /** 当前活跃线路类型（`lan` / `tailscale` / `relay`），未建连时返回 `null`。 */
  get activeRoute(): RouteTarget['kind'] | null {
    return this.activeRouteKind ?? null;
  }

  get state(): { phase: LinkPhase; reason?: string; routeKind?: RouteTarget['kind'] } {
    return {
      phase: this.phase,
      ...(this.reason !== undefined ? { reason: this.reason } : {}),
      ...(this.activeRouteKind ? { routeKind: this.activeRouteKind } : {}),
    };
  }

  /** 在途写操作的回执属于原连接，禁止在请求结束前主动断开。 */
  get canSwitchRoute(): boolean {
    return !this.finished && this.phase === 'connected' && this.requests === 0;
  }

  /** 首次连接使用全部线路，切回探测只尝试优先级更高的线路，沿用同一套失败分类。 */
  async connect(upgradeFrom?: RouteTarget['kind']): Promise<void> {
    if (this.phase === 'connected' || this.finished) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.run(upgradeFrom).finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  /** 发起一次业务请求；未连接时按 `SERVICE_INVALIDATED` 拒绝。 */
  async request(method: string, params: unknown): Promise<unknown> {
    if (!this.peer || this.phase !== 'connected') throw new Error('SERVICE_INVALIDATED');
    this.requests++;
    try {
      this.revision++;
      const result = await this.peer.request(method, params);
      const id = (params as { subscriptionId?: string } | null)?.subscriptionId;
      if (
        method === 'session.attach' ||
        (method === 'session.detach' && id === this.attached?.subscriptionId)
      ) {
        this.attached = method === 'session.attach' ? (result as typeof this.attached) : undefined;
        this.cursor =
          method === 'session.attach'
            ? (result as { timeline?: TimelineSubscribeResult }).timeline
            : undefined;
        this.live = false;
      } else if (method === 'timeline.subscribe') {
        this.cursor = result as TimelineSubscribeResult;
        this.live = false;
      } else if (this.cursor && id === this.cursor.subscriptionId) {
        if (method === 'timeline.resume') {
          const resume = result as { status: string; headSeq: number };
          this.live = resume.status === 'live';
          if (this.live)
            this.cursor = {
              ...this.cursor,
              headSeq: Math.max(this.cursor.headSeq, resume.headSeq),
            };
        } else if (method === 'timeline.unsubscribe') this.cursor = undefined;
      }
      return result;
    } finally {
      this.requests--;
    }
  }

  /** 主动关闭；幂等，不改变阶段也不再回调失败原因。 */
  close(): void {
    if (this.finished) return;
    this.finished = true;
    this.inbound.close('CLIENT_CLOSED');
    this.peer?.close('CLIENT_CLOSED');
    try {
      this.transport?.close();
    } catch {
      // 关闭本身幂等。
    }
  }

  private async run(upgradeFrom?: RouteTarget['kind']): Promise<void> {
    this.setPhase('connecting');
    const targets = upgradeFrom
      ? this.options.routes
        ? higherPriorityTargets(upgradeFrom, this.options.routes)
        : []
      : resolveCandidateTargets(this.options.url, this.options.routes);
    if (targets.length === 0) {
      this.fail(this.options.routes ? 'NO_ROUTES' : 'HOST_UNAVAILABLE');
      return;
    }

    let opened: ActiveTransport | null = null;
    let lastErrorCode = 'HOST_UNAVAILABLE';

    for (const target of targets) {
      if (this.finished) return;
      try {
        opened = await this.openTarget(target);
        break;
      } catch (error) {
        const transportCode = toTransportErrorCode(error);
        const action = classifyTransportFailure(transportCode);
        lastErrorCode = transportCode.toUpperCase();
        if (action === 'security_abort' || action === 'revoked_abort') {
          this.fail(lastErrorCode);
          return;
        }
      }
    }

    if (!opened) {
      this.fail(lastErrorCode);
      return;
    }
    if (this.finished) {
      opened.close();
      return;
    }
    this.transport = opened;
    this.activeRouteKind = opened.kind;

    const stream: ByteStream = {
      send: (frame) => opened.send(frame),
      receive: () => this.inbound.receive(),
    };
    let channel: SecureChannel;
    try {
      const result = await withTimeout(
        initiateChannel(stream, {
          random: { bytes: (length) => Crypto.getRandomValues(new Uint8Array(length)) },
          hostStaticKey: this.options.hostStaticKey,
          deviceSecretKey: this.options.deviceSecretKey,
          deviceName: this.options.deviceName,
          ...(this.options.invitationCode ? { invitationCode: this.options.invitationCode } : {}),
        }),
        REMOTE_LIMITS.handshakeMs,
      );
      channel = result.channel;
      if (result.authorization.status === 'pairing_pending') {
        this.setPhase('pairing');
        const final = await withTimeout(
          readAuthorizationResult(channel, stream),
          REMOTE_LIMITS.pairingConfirmMs + PAIRING_SLACK_MS,
        );
        if (final.status !== 'authorized') {
          this.fail(final.status === 'rejected' ? final.reasonCode : 'REMOTE_UNAUTHORIZED');
          return;
        }
      } else if (result.authorization.status === 'rejected') {
        this.fail(result.authorization.reasonCode);
        return;
      }
    } catch (error) {
      this.fail(codeOf(error, 'HANDSHAKE_FAILED'));
      return;
    }
    if (this.finished) return;

    const parser = new RecordParser(channel.maxRecordPlaintext);
    const wire: RemoteWire = {
      send: (frame) => {
        if (this.finished) throw new Error('SERVICE_INVALIDATED');
        opened.send(frame);
      },
      onRecord: (listener) =>
        this.inbound.listen((frame) => {
          let records: Uint8Array[];
          try {
            records = parser.push(frame);
          } catch {
            this.fail('RECORD_FRAME_INVALID');
            return;
          }
          for (const record of records) listener(record);
        }),
      close: (reason) => this.fail(reason),
      ...(opened.bufferedBytes ? { bufferedBytes: opened.bufferedBytes } : {}),
      ...(opened.canAccept ? { canAccept: opened.canAccept } : {}),
      ...(opened.onDrain ? { onDrain: opened.onDrain } : {}),
    };
    this.peer = new RemotePeer(
      channel,
      wire,
      {
        onEvent: (method, subscriptionId, seq, params) => {
          if (method === REMOTE_EVENTS.routesUpdated) {
            if (this.finished || subscriptionId !== null || seq !== null) return;
            const parsed = HostRoutesSnapshot.safeParse(params);
            if (!parsed.success) {
              this.fail('PROTOCOL_ERROR');
              return;
            }
            this.options.onRoutesUpdated?.(parsed.data);
            return;
          }
          this.revision++;
          if (this.cursor && subscriptionId === this.cursor.subscriptionId) {
            if (method === 'timeline.delta') {
              const head = (params as { seq: number }).seq;
              if (head > this.cursor.headSeq) this.cursor = { ...this.cursor, headSeq: head };
            } else this.live = false;
          }
          this.options.onEvent(method, subscriptionId, params, seq);
        },
        onClose: (reason) => this.fail(reason),
      },
      {
        requestTimeoutMs: REQUEST_TIMEOUT_MS,
        randomId: () => Crypto.randomUUID(),
        heartbeat: true,
      },
    );
    this.setPhase('connected');
  }

  private async openTarget(target: RouteTarget): Promise<ActiveTransport> {
    const timeoutMs = ROUTE_DIAL_TIMEOUT_MS[target.kind];
    if (target.kind === 'relay') {
      if (!target.routeId) throw new NormalizedTransportError('wss_handshake_unknown');
      const relay = await openMobileRelayChannel({
        relayUrl: target.url,
        routeId: target.routeId,
        timeoutMs,
        onFrame: (frame) => this.inbound.push(frame),
      });
      relay.onClose((code) => this.fail(code.toUpperCase()));
      return {
        kind: 'relay',
        send: (frame) => relay.send(frame),
        bufferedBytes: () => relay.bufferedBytes(),
        canAccept: (bytes) => relay.canAccept(bytes),
        onDrain: (listener) => relay.onDrain(listener),
        close: () => relay.close(),
      };
    }

    if (target.kind === 'tailscale') {
      const wss = await openMobileWssSocket(target.url, timeoutMs);
      wss.onBinary((frame) => this.inbound.push(frame));
      wss.onClose((code) => this.fail(code.toUpperCase()));
      return {
        kind: 'tailscale',
        send: (frame) => wss.sendBinary(frame),
        close: () => wss.close(),
      };
    }

    // LAN 明文 WS + Noise（Android 走专属模块，iOS 走标准 WebSocket）
    const lan = await openLanSocket(target.url, timeoutMs, (frame) => this.inbound.push(frame));
    lan.onclose = () => this.fail('TRANSPORT_CLOSED');
    lan.onerror = () => this.fail('TRANSPORT_CLOSED');
    if (lan.readyState !== 1) {
      queueMicrotask(() => this.fail('TRANSPORT_CLOSED'));
    }
    return {
      kind: 'lan',
      send: (frame) => lan.send(frame),
      close: () => lan.close(1000, 'CLIENT_CLOSED'),
    };
  }

  private setPhase(phase: LinkPhase): void {
    if (this.finished && phase !== 'failed') return;
    this.phase = phase;
    this.reason = undefined;
    this.options.onPhase(phase);
  }

  private fail(reason: string): void {
    if (this.finished) return;
    this.finished = true;
    this.peer?.close(reason);
    this.inbound.close(reason);
    this.phase = 'failed';
    this.reason = reason;
    try {
      this.transport?.close();
    } catch {
      // 同上：关闭幂等。
    }
    this.options.onPhase('failed', reason);
  }
}

interface LanSocketLike {
  binaryType: string;
  readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
}

interface LanSocketConstructor {
  new (url: string): LanSocketLike;
  readonly OPEN: number;
}

async function openLanSocket(
  url: string,
  timeoutMs: number,
  push: (frame: Uint8Array) => void,
): Promise<LanSocketLike> {
  if (!isRemoteUrl(url)) throw new NormalizedTransportError('network_unreachable');
  const Constructor: LanSocketConstructor | undefined =
    Platform.OS === 'android'
      ? AndroidLanSocket
      : (globalThis as { WebSocket?: LanSocketConstructor }).WebSocket;
  if (!Constructor) throw new NormalizedTransportError('network_unreachable');
  let socket: LanSocketLike;
  try {
    socket = new Constructor(url);
  } catch {
    // LAN 为明文 WS，原生模块缺失或同步建连失败按网络不可达处理，允许平滑回退到 Tailscale / Relay。
    throw new NormalizedTransportError('network_unreachable');
  }
  socket.binaryType = 'arraybuffer';
  socket.onmessage = (event) => {
    const data = event.data;
    if (data instanceof ArrayBuffer) push(new Uint8Array(data));
    else if (ArrayBuffer.isView(data))
      push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  };
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        socket.close(1000, 'CONNECT_TIMEOUT');
      } catch {
        // 忽略
      }
      reject(new NormalizedTransportError('dial_timeout'));
    }, timeoutMs);
    socket.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    socket.onclose = socket.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new NormalizedTransportError('network_unreachable'));
    };
  });
  return socket;
}

function resolveCandidateTargets(url: string, routes?: HostRoutesSnapshot): RouteTarget[] {
  if (routes) {
    return orderedRemoteTargets(routes);
  }
  const lanMatch = /^ws:\/\/([0-9.]+):([1-9]\d{0,4})\/kapibala$/.exec(url);
  if (lanMatch && isPrivateIpv4(lanMatch[1]!) && Number(lanMatch[2]) <= 65535) {
    return [{ kind: 'lan', url }];
  }
  if (isTailnetUrl(url)) {
    return [{ kind: 'tailscale', url }];
  }
  if (isRelayUrl(url)) {
    return [];
  }
  return [];
}

function toTransportErrorCode(error: unknown): TransportErrorCode {
  if (error instanceof NormalizedTransportError) return error.code;
  return 'wss_handshake_unknown';
}

function withTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    task.finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('HOST_UNAVAILABLE')), ms);
    }),
  ]);
}

function codeOf(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : '';
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(message) ? message : fallback;
}
