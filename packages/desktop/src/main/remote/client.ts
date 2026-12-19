import {
  type AuthorizationResult,
  type ByteStream,
  MAX_DEVICE_NAME_BYTES,
  RecordParser,
  type SecureChannel,
  initiateChannel,
  readAuthorizationResult,
} from '@kiturone/kapibala-protocol/noise';
import {
  HostRoutesSnapshot,
  InboundQueue,
  REMOTE_EVENTS,
  REMOTE_LIMITS,
  RelayRouteEvent,
  RemotePeer,
  type RemoteWire,
  isRemoteUrl,
} from '@kiturone/kapibala-protocol/remote';
import type { RemoteHostTransport, RemoteLinkPhase } from '../../shared/remote-window.js';
import { withTimeout } from './handshake-timeout.js';
import { type ClientBinarySocket, openRelaySocket } from './relay-client.js';
import type { RelaySocketFactory } from './relay-host.js';

/** 浏览器与 Node 共用的最小 WebSocket 形状；只声明本文件真正使用的成员。 */
interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

interface SocketConstructor {
  new (url: string): SocketLike;
}

const SOCKET_OPEN = 1;
/** 连接建立与 Noise 握手的独立预算；两者都不含人工确认时间。 */
const CONNECT_TIMEOUT_MS = 10_000;
/** 人工确认预算之外的宽限：网络抖动不应把「主机已批准」变成一次虚假失败。 */
const PAIRING_SLACK_MS = 15_000;
/** 单条请求的应用层超时；超过即按主机不可用处理，由调用方决定是否重试。 */
const REQUEST_TIMEOUT_MS = 30_000;

/** 访问端只信任已配对公钥，路由更新仅来自该公钥认证的直连通道。 */
export interface RemoteHostClientOptions {
  readonly url: string;
  readonly routes?: HostRoutesSnapshot;
  readonly onRoutesUpdated?: (snapshot: HostRoutesSnapshot) => void;
  readonly relayUrl?: string;
  readonly relayRouteId?: string;
  readonly relaySocketFactory?: RelaySocketFactory;
  readonly hostStaticKey: Uint8Array;
  readonly deviceSecretKey: Uint8Array;
  readonly deviceName: string;
  /** 首次配对时携带；已配对主机省略，主机按设备公钥识别。 */
  readonly invitationCode?: Uint8Array;
  readonly onPhase: (phase: RemoteLinkPhase, reason?: string) => void;
  readonly onRelayRoute?: (route: RelayRouteEvent) => void;
  readonly onEvent: (method: string, subscriptionId: string | null, params: unknown) => void;
}

/**
 * 主进程侧的出站访问端：一条连接只服务一台主机，关闭后不再复用。
 *
 * 前置约束：
 * - 主机公钥必须来自配对记录，不能来自本次连接的自声明；
 * - 只有阶段为 `connected` 时才能发起业务请求，其余阶段一律拒绝。
 *
 * 失败边界：连接、握手或记录认证失败都直接关闭整条连接并上报固定原因码，
 *   不做「跳过坏帧继续用」的降级——通道一旦失去完整性，后续内容无法再被信任。
 *
 * 设计取舍：Noise 与协议驱动都留在主进程，渲染层只拿到通过 MessagePort 转发的
 *   已解密 JSON；这样窗口进程既不接触密钥，也无法伪造连接身份。
 */
export class RemoteHostClient {
  private socket?: ClientBinarySocket;
  private peer?: RemotePeer;
  private readonly inbound = new InboundQueue(() => this.fail('PAYLOAD_TOO_LARGE'));
  private phase: RemoteLinkPhase = 'idle';
  private reason: string | undefined;
  private finished = false;
  private viaRelay = false;
  private activeTransport?: RemoteHostTransport;
  private connecting?: Promise<void>;

  constructor(private readonly options: RemoteHostClientOptions) {}

  /** 当前阶段；失败后保留 `reason` 供窗口与设置页展示。 */
  get state(): { phase: RemoteLinkPhase; reason?: string } {
    return this.reason === undefined
      ? { phase: this.phase }
      : { phase: this.phase, reason: this.reason };
  }

  /** 已连接时的实际传输路径；未连接时返回 undefined。 */
  get transport(): RemoteHostTransport | undefined {
    return this.phase === 'connected' ? this.activeTransport : undefined;
  }

  /** 建立连接并完成握手；失败后必须新建实例才能重试，避免复用半条通道。 */
  async connect(): Promise<void> {
    if (this.phase === 'connected' || this.finished) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.run().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  /** 发起一次业务请求；未连接时按 `SERVICE_INVALIDATED` 拒绝。 */
  async request(method: string, params: unknown): Promise<unknown> {
    if (!this.peer || this.phase !== 'connected') throw new Error('SERVICE_INVALIDATED');
    return await this.peer.request(method, params);
  }

  /** 主动关闭：不改变阶段，也不再回调失败原因。 */
  close(): void {
    if (this.finished) return;
    this.finished = true;
    this.inbound.close('CLIENT_CLOSED');
    this.peer?.close('CLIENT_CLOSED');
    try {
      this.socket?.close(1000, 'CLIENT_CLOSED');
    } catch {
      // 连接可能已经处于关闭流程；关闭本身幂等。
    }
  }

  private async run(): Promise<void> {
    this.setPhase('connecting');
    let socket: ClientBinarySocket;
    try {
      socket = await this.openTransport();
    } catch (error) {
      this.fail(codeOf(error, 'HOST_UNAVAILABLE'));
      return;
    }
    if (this.finished) {
      socket.close(1000, 'CLIENT_CLOSED');
      return;
    }
    this.socket = socket;
    socket.addEventListener('close', () => this.fail('TRANSPORT_CLOSED'));
    socket.addEventListener('error', () => this.fail('TRANSPORT_CLOSED'));
    const stream: ByteStream = {
      send: (frame) => socket.send(frame),
      receive: () => this.inbound.receive(),
    };
    let channel: SecureChannel;
    try {
      const result = await withTimeout(
        initiateChannel(stream, {
          hostStaticKey: this.options.hostStaticKey,
          deviceSecretKey: this.options.deviceSecretKey,
          deviceName: truncateDeviceName(this.options.deviceName),
          ...(this.options.invitationCode ? { invitationCode: this.options.invitationCode } : {}),
        }),
        CONNECT_TIMEOUT_MS,
        'HOST_UNAVAILABLE',
      );
      channel = result.channel;
      if (result.authorization.status === 'pairing_pending') {
        this.setPhase('pairing');
        const final = await withTimeout(
          readAuthorizationResult(channel, stream),
          REMOTE_LIMITS.pairingConfirmMs + PAIRING_SLACK_MS,
          'HOST_UNAVAILABLE',
        );
        if (final.status !== 'authorized') {
          this.fail(rejectionCode(final));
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
    // 记录层与主机侧同构：WebSocket 帧是「长度前缀 + 密文」，必须经 RecordParser 切分后再交给 peer。
    // 直接把手上的帧当密文会带上长度头，导致每条入站记录都过不了认证。
    const parser = new RecordParser(channel.maxRecordPlaintext);
    const wire: RemoteWire = {
      send: (frame) => {
        if (this.finished) throw new Error('SERVICE_INVALIDATED');
        socket.send(frame);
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
    };
    this.peer = new RemotePeer(
      channel,
      wire,
      {
        onEvent: (method, subscriptionId, seq, params) => {
          if (method === REMOTE_EVENTS.routesUpdated) {
            if (this.finished || subscriptionId !== null || seq !== null) return;
            const snapshot = HostRoutesSnapshot.safeParse(params);
            if (!snapshot.success) return this.fail('PROTOCOL_ERROR');
            try {
              this.options.onRoutesUpdated?.(snapshot.data);
            } catch {
              this.fail('REMOTE_STORAGE_UNAVAILABLE');
            }
            return;
          }
          if (method !== REMOTE_EVENTS.relayRoute)
            return this.options.onEvent(method, subscriptionId, params);
          if (this.viaRelay || this.finished || subscriptionId !== null || seq !== null) return;
          const route = RelayRouteEvent.safeParse(params);
          if (!route.success) return this.fail('PROTOCOL_ERROR');
          try {
            this.options.onRelayRoute?.(route.data);
          } catch {
            this.fail('REMOTE_STORAGE_UNAVAILABLE');
          }
        },
        onClose: (reason) => this.fail(reason),
      },
      { requestTimeoutMs: REQUEST_TIMEOUT_MS, heartbeat: true },
    );
    this.setPhase('connected');
  }

  /**
   * 优先尝试已配置的直连地址（局域网或 Tailscale），不可达或超时后自动回退到自部署 Relay；
   * 纯 Relay 主机直接走 Relay，不浪费直连超时预算。
   */
  private async openTransport(): Promise<ClientBinarySocket> {
    const push = (frame: Uint8Array) => this.inbound.push(frame);
    const routes = this.options.routes;
    if (
      routes &&
      this.options.url !== (routes.lan?.url ?? routes.tailscale?.url ?? routes.relay?.url ?? '')
    )
      throw new Error('PAIRING_LINK_INVALID');
    const directUrls = routes
      ? [routes.lan?.url, routes.tailscale?.url]
      : [
          isRemoteUrl(this.options.url) || this.options.url.startsWith('ws://127.0.0.1:')
            ? this.options.url
            : undefined,
        ];
    for (const url of directUrls) {
      if (!url) continue;
      try {
        const timeoutMs = url.startsWith('wss:') ? 3_000 : 1_500;
        const direct = await openSocket(url, push, timeoutMs);
        this.activeTransport = url.startsWith('wss:') ? 'tailnet' : 'lan';
        return direct;
      } catch (error) {
        if (this.finished || !(error instanceof Error) || error.message !== 'HOST_UNAVAILABLE')
          throw error;
      }
    }
    const relayUrl = routes ? routes.relay?.url : this.options.relayUrl;
    const routeId = routes ? routes.relay?.routeId : this.options.relayRouteId;
    if (relayUrl && routeId) {
      this.viaRelay = true;
      this.activeTransport = 'relay';
      return await openRelaySocket({
        relayUrl,
        routeId,
        push,
        socketFactory: this.options.relaySocketFactory,
      });
    }

    throw new Error(
      routes && !routes.lan && !routes.tailscale && !routes.relay
        ? 'NO_ROUTES'
        : 'HOST_UNAVAILABLE',
    );
  }

  private setPhase(phase: RemoteLinkPhase): void {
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
      this.socket?.close(1000, 'CLIENT_FAILED');
    } catch {
      // 连接可能已经处于关闭流程；关闭本身幂等。
    }
    this.options.onPhase('failed', reason);
  }
}

/**
 * 把系统主机名裁剪为握手协议允许的设备名。
 * 前置约束：`os.hostname()` 在不同平台可能为空或超过 64 字节 UTF-8，协议层会直接拒绝整个握手。
 * 失败边界：只按码点截断，不产生半个多字节字符；空名回退为固定标识。
 */
function truncateDeviceName(raw: string): string {
  const trimmed = raw.trim();
  let name = '';
  for (const character of trimmed) {
    if (Buffer.byteLength(name + character) > MAX_DEVICE_NAME_BYTES) break;
    name += character;
  }
  return name || 'kapibala';
}

/**
 * 打开一条 WebSocket 并把后续二进制消息交给 `push`。
 * 前置约束：重连前复查持久化地址，避免旧版本保存的非规范主机名被重新使用。
 * 失败边界：运行时不提供全局 WebSocket 时抛 TRANSPORT_UNAVAILABLE，而不是尝试自行实现 TLS。
 */
async function openSocket(
  url: string,
  push: (frame: Uint8Array) => void,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<SocketLike> {
  // 回环仅供进程内测试与本机直连，邀请解析始终拒绝回环。
  if (!isRemoteUrl(url) && !/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/kapibala$/.test(url))
    throw new Error('HOST_UNAVAILABLE');
  const Constructor = (globalThis as { WebSocket?: SocketConstructor }).WebSocket;
  if (!Constructor) throw new Error('TRANSPORT_UNAVAILABLE');
  let socket: SocketLike;
  try {
    socket = new Constructor(url);
  } catch (error) {
    throw new Error(connectionFailure(url, error));
  }
  socket.binaryType = 'arraybuffer';
  let opened = false;
  socket.addEventListener('message', (event) => {
    if (!opened) return;
    const data = (event as { data?: unknown }).data;
    if (data instanceof ArrayBuffer) push(new Uint8Array(data));
    else if (ArrayBuffer.isView(data))
      push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  });
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        socket.close(1000, 'CONNECT_TIMEOUT');
      } catch {
        // 已关闭的连接不需要再处理。
      }
      reject(new Error('HOST_UNAVAILABLE'));
    }, timeoutMs);
    timer.unref?.();
    socket.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      opened = true;
      clearTimeout(timer);
      resolve();
    });
    const rejectConnection = (event: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(connectionFailure(url, event)));
    };
    socket.addEventListener('error', rejectConnection);
    socket.addEventListener('close', rejectConnection);
  });
  if (socket.readyState !== SOCKET_OPEN) throw new Error('HOST_UNAVAILABLE');
  return socket;
}

const NETWORK_FAILURES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** WSS 仅允许明确的网络故障切换路径。运行时隐藏证书原因时保守停止，不透出系统异常文本。 */
function connectionFailure(url: string, event: unknown): string {
  if (!url.startsWith('wss:')) return 'HOST_UNAVAILABLE';
  let networkFailure = false;
  let current = event;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth++) {
    const { code, error, cause, message } = current as Record<string, unknown>;
    if (typeof code === 'string' && NETWORK_FAILURES.has(code)) networkFailure = true;
    if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(`${String(code)} ${String(message)}`))
      return 'TLS_VERIFICATION_FAILED';
    current = error ?? cause;
  }
  return networkFailure ? 'HOST_UNAVAILABLE' : 'TLS_CONNECTION_FAILED';
}

/** 授权结果里的拒绝码；缺省按未授权处理，不把空字符串当成成功。 */
function rejectionCode(result: AuthorizationResult): string {
  return result.status === 'rejected' ? result.reasonCode : 'REMOTE_UNAUTHORIZED';
}

/** 把异常收敛为固定错误码；未知异常不向窗口泄漏内部措辞。 */
function codeOf(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : '';
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(message) ? message : fallback;
}
