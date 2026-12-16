/**
 * 远程应用协议的固定预算。
 * 设计取舍：全部写成常量而不是配置项，两端与服务端读同一份数字；
 *   任何一处放宽都必须同时通过分片、快照与 Worker 转发三层校验，避免只在一端放大额度。
 */
export const REMOTE_LIMITS = Object.freeze({
  /** 单条文本消息的 UTF-8 上限。 */
  textBytes: 16 * 1024,
  /** 单条远程消息正文的 UTF-8 上限；超出按 UTF-8 边界截断并带显示标记。 */
  messageBodyBytes: 128 * 1024,
  /** 单个会话快照的序列化上限；活动内容本身超预算时断开该订阅。 */
  snapshotBytes: 4 * 1024 * 1024,
  /** 首屏与每页历史的消息条数。 */
  pageMessages: 40,
  /** 首屏与每页历史的正文预算。 */
  pageBytes: 512 * 1024,
  /** 会话列表每页条数。 */
  sessionPage: 30,
  /** 历史游标有效期。 */
  cursorTtlMs: 5 * 60_000,
  /** 一条逻辑消息分片后的单片上限，留足 JSON 信封与记录头的余量。 */
  chunkBytes: 32 * 1024,
  /** 单条已认证入站连接数上限。 */
  inboundConnections: 8,
  /** 每连接活跃会话订阅数上限。 */
  connectionSubscriptions: 1,
  /** 远程独占已打开会话上限。 */
  remoteSessions: 2,
  /** 远程发起的并发运行上限。 */
  remoteRuns: 2,
  /** 远程回执子预算（全局 1024 的四分之一）。 */
  remoteOperations: 256,
  /** 待人工确认的配对数量上限。 */
  pendingPairings: 1,
  /** 握手总预算。 */
  handshakeMs: 10_000,
  /** 人工确认预算。 */
  pairingConfirmMs: 120_000,
  /** 邀请有效期。 */
  invitationTtlMs: 5 * 60_000,
  /** 前台端点无有效入站帧后发送加密 ping 的空闲间隔。 */
  heartbeatIdleMs: 30_000,
  /** 从最后一次有效接收起未收到响应的断线判定超时。 */
  heartbeatTimeoutMs: 75_000,
});

/** 远程错误码：只放固定枚举，响应里不夹带任何主机侧细节。 */
export const REMOTE_ERROR_CODES = [
  'INVALID_REQUEST',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'HOST_UNAVAILABLE',
  'SERVICE_INVALIDATED',
  'WORKSPACE_NOT_FOUND',
  'SESSION_NOT_FOUND',
  'SUBSCRIPTION_UNKNOWN',
  'HISTORY_STALE',
  'CATALOG_STALE',
  'MODEL_UNAVAILABLE',
  'SESSION_BUSY',
  'SESSION_LIMIT',
  'RUN_LIMIT',
  'OPERATION_CONFLICT',
  'OPERATION_LIMIT',
  'OPERATION_UNKNOWN',
  'APPROVAL_EXPIRED',
  'UNSUPPORTED_METHOD',
  'RATE_LIMITED',
  'PAYLOAD_TOO_LARGE',
] as const;
export type RemoteErrorCode = (typeof REMOTE_ERROR_CODES)[number];
