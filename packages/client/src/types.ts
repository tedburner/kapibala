import type { HostRoutesSnapshot, TimelineItem } from '@kiturone/kapibala-protocol/remote';

/** 线路类型，优先级固定为 `lan > tailscale > relay`（本机回环用 `local`）。 */
export type RouteKind = 'local' | 'lan' | 'tailscale' | 'relay';

/** 远程三线路优先级顺序。 */
export const REMOTE_ROUTE_PRIORITY: readonly ('lan' | 'tailscale' | 'relay')[] = [
  'lan',
  'tailscale',
  'relay',
];

/** 单条可拨号候选目标。 */
export interface RouteTarget {
  readonly kind: RouteKind;
  readonly url: string;
  readonly routeId?: string;
}

/** 平台网络层允许上报的白名单故障码；禁止解析非结构化错误文案。 */
export type TransportErrorCode =
  | 'network_unreachable'
  | 'dns_failed'
  | 'dial_timeout'
  | 'host_offline'
  | 'transport_closed'
  | 'tls_error'
  | 'host_key_mismatch'
  | 'noise_auth_failed'
  | 'protocol_version_mismatch'
  | 'wss_handshake_unknown'
  | 'device_revoked'
  | 'sharing_disabled'
  | 'pairing_rejected';

/** 规范化传输错误；由平台适配器构造，供选路与熔断状态机消费。 */
export class NormalizedTransportError extends Error {
  constructor(
    public readonly code: TransportErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'NormalizedTransportError';
  }
}

/** 已认证的底层连接句柄（由桌面 Loopback / Daemon 代理或移动端原生传输提供）。 */
export interface DaemonConnection {
  readonly route: RouteTarget;
  /** 发起 RPC 请求；超时或断线抛出错误。 */
  request<T = unknown>(method: string, params: unknown): Promise<T>;
  /** 订阅服务端推送事件；返回取消函数。 */
  onEvent(
    listener: (
      method: string,
      subscriptionId: string | null,
      seq: number | null,
      params: unknown,
    ) => void,
  ): () => void;
  /** 订阅底层断线事件；返回取消函数。 */
  onClose(listener: (code: TransportErrorCode) => void): () => void;
  /** 主动关闭连接，幂等。 */
  close(reason?: string): void;
}

/** 平台传输适配器契约；业务 UI 与 `ClientRuntime` 永不直接触碰密钥或原生网络套接字。 */
export interface DaemonTransport {
  /** 建立并认证一条指向指定线路的连接，内部须遵守传入的拨号超时。 */
  connect(target: RouteTarget, options: { readonly timeoutMs: number }): Promise<DaemonConnection>;
  /** 可选：订阅系统网络恢复或应用回前台事件以重置网络退避。 */
  onNetworkResume?: (listener: () => void) => () => void;
}

/** 客户端连接生命周期阶段。 */
export type ConnectionPhase =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'security_aborted'
  | 'revoked';

/** 在途或已提交的写入操作回执状态。 */
export interface TrackedOperation {
  readonly operationId: string;
  readonly method: string;
  readonly sessionId?: string;
  readonly status: 'inflight' | 'accepted' | 'completed' | 'uncertain' | 'failed';
  readonly errorCode?: string;
  readonly createdAt: number;
}

/** 单会话已应用 Timeline 视图快照。 */
export interface TimelineViewState {
  readonly sessionId: string;
  readonly epoch: number | null;
  readonly projectionId: string | null;
  readonly lastSeq: number;
  readonly items: readonly TimelineItem[];
  readonly status: 'idle' | 'syncing' | 'live' | 'resyncing' | 'revoked';
}

/** 主机路由配置（兼容单本机回环与三线路远程主机）。 */
export type RouteConfig =
  | { readonly mode: 'local'; readonly localUrl: string }
  | { readonly mode: 'remote'; readonly routes: HostRoutesSnapshot };
