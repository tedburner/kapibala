import { z } from 'zod';

/**
 * 远程连接的传输路径。
 * 设计取舍：路径只影响可达性、心跳与审计归属，永远不影响权限——权限由 agent-host 按设备授权判定。
 */
export const REMOTE_TRANSPORTS = ['lan', 'direct', 'relay'] as const;
export type RemoteTransport = (typeof REMOTE_TRANSPORTS)[number];

/** 连接、请求与配对的标识统一使用 UUID，避免把任何设备或路由信息编码进 ID。 */
const connectionId = z.uuid();
const method = z.string().min(1).max(64);

/**
 * 主进程在远端完成传输层认证后声明的连接身份。
 * 前置约束：只能由主进程经远程专用端口发出；deviceKey 是设备公钥的 SHA-256 小写十六进制指纹。
 * 失败边界：agent-host 不信任该声明之外的任何自报身份，授权结果以 authorizer 的判定为准。
 */
export const RemoteConnectionBind = z
  .object({
    kind: z.literal('bind'),
    connectionId,
    deviceKey: z.string().regex(/^[0-9a-f]{64}$/),
    deviceName: z.string().min(1).max(120),
    transport: z.enum(REMOTE_TRANSPORTS),
  })
  .strict();
export type RemoteConnectionBind = z.infer<typeof RemoteConnectionBind>;

/** 主进程撤销一条连接：断线、撤销授权、关闭共享或服务换代时发出，幂等。 */
export const RemoteConnectionUnbind = z
  .object({
    kind: z.literal('unbind'),
    connectionId,
    reason: z.string().min(1).max(64),
  })
  .strict();
export type RemoteConnectionUnbind = z.infer<typeof RemoteConnectionUnbind>;

/**
 * 主进程代某条已认证连接转交的远程业务请求。
 * 前置约束：连接必须先完成 bind；method 必须在 agent-host 的远程白名单内。
 */
export const RemoteCall = z
  .object({
    kind: z.literal('call'),
    requestId: z.uuid(),
    connectionId,
    method,
    params: z.unknown(),
  })
  .strict();
export type RemoteCall = z.infer<typeof RemoteCall>;

/**
 * 一台已授权设备的授权快照。
 * 前置约束：由主进程按持久授权生成，`grantGeneration` 在撤销或收窄权限时递增。
 * 设计取舍：权限拆成「可观察的工作区集合 + 发送 + 审批」三项，而不是给一个角色名：
 *   远端能做的事必须能在授权页逐项勾选，角色名会让「只读」这类词在两端有不同解释。
 */
export const RemoteDeviceGrant = z
  .object({
    deviceKey: z.string().regex(/^[0-9a-f]{64}$/),
    deviceName: z.string().min(1).max(120),
    grantGeneration: z.number().int().nonnegative(),
    /** 全选时由宿主按实时登记和信任状态判定，禁止把通配符写入 ID 列表。 */
    allWorkspaces: z.boolean().optional(),
    workspaces: z.array(z.string().min(1).max(256)).max(32),
    canSend: z.boolean(),
    canApprove: z.boolean(),
  })
  .strict();
export type RemoteDeviceGrant = z.infer<typeof RemoteDeviceGrant>;

/**
 * 主进程推送的设备授权快照。
 * 前置约束：整份替换而不是增量补丁——授权收窄与撤销都必须能在一帧里表达完整结果。
 * 失败边界：`sharingEnabled` 为假时 agent-host 拒绝一切远程接入，并让已登记的连接失效。
 */
export const RemoteGrantsSync = z
  .object({
    kind: z.literal('grants'),
    revision: z.number().int().nonnegative(),
    sharingEnabled: z.boolean(),
    devices: z.array(RemoteDeviceGrant).max(64),
  })
  .strict();
export type RemoteGrantsSync = z.infer<typeof RemoteGrantsSync>;

/** 主机侧 Relay 隧道的实时连接状态。 */
export type RemoteRelayState = 'disabled' | 'connecting' | 'connected' | 'error';

/** 全局共享开关与能力上限；设备只能在此基础上再收窄，不能扩大。 */
export interface RemoteSharingSettings {
  /** 已有 Tailscale 端点默认只监听回环，明确开启后才额外绑定私网网卡。 */
  allowLanAlongsideTailnet?: boolean;
  /** 由本机 Tailscale HTTPS 入口转发。清空恢复局域网。 */
  tailnetUrl?: string;
  /** 自部署 Cloudflare Worker 中继基础地址（规范化为 `wss://<host>`）。 */
  relayUrl?: string;
  /** 本机在中继上的高熵路由标识（16–64 位小写字母与数字）；重置可立即作废旧路由。 */
  relayRouteId?: string;
  /** 是否已在主进程安全存储了主机注册密钥（`RELAY_TOKEN`）；绝不回传明文。 */
  hasRelayToken?: boolean;
  enabled: boolean;
  /** 开启后覆盖现在和今后加入的可信项目，保留手动列表供关闭后恢复。 */
  allWorkspaces: boolean;
  /** 手动选择的工作区 ID；手动模式下空列表不授予任何访问权限。 */
  workspaces: string[];
  canSend: boolean;
  canApprove: boolean;
}

/** 设置页可提交的共享设置补丁；未出现的字段保持不变。 */
export type RemoteSharingPatch = Partial<
  Omit<RemoteSharingSettings, 'hasRelayToken' | 'relayRouteId'>
> & {
  /** 仅写入方向：设置或清空（空字符串）主机注册密钥 `RELAY_TOKEN`。 */
  relayToken?: string;
  /** 为真时重新生成一条新的 `relayRouteId`，旧路由上的连接随之失效。 */
  resetRelayRoute?: boolean;
};

/** 设置页检测自部署 Relay `/healthz` 的结果。 */
export interface RemoteRelayProbeResult {
  readonly ok: boolean;
  readonly version?: number;
  readonly error?: string;
}

/** 设置页展示的一台已配对设备；不含任何密钥材料。 */
export interface RemoteDeviceSummary {
  readonly deviceKey: string;
  readonly deviceName: string;
  readonly allWorkspaces: boolean;
  readonly workspaces: string[];
  readonly canSend: boolean;
  readonly canApprove: boolean;
  readonly pairedAt: number;
  readonly lastSeenAt: number | null;
}

/**
 * 远程访问状态快照。
 * 前置约束：只含展示所需信息与一次性邀请码，不含私钥、共享密钥或对端地址历史。
 * 设计取舍：把「监听地址列表」与「实际绑定端口」分开——绑定只取一个私网地址，
 *   但用户需要看到全部可填写地址；空数组表示当前未监听。
 */
export interface RemoteStatus {
  readonly enabled: boolean;
  readonly port: number;
  readonly addresses: string[];
  readonly fingerprint: string;
  readonly sharing: RemoteSharingSettings;
  readonly devices: RemoteDeviceSummary[];
  readonly invitation: {
    readonly code: string;
    readonly expiresAt: number;
    readonly uri: string;
  } | null;
  readonly pairing: {
    readonly pairingId: string;
    readonly deviceName: string;
    readonly fingerprint: string;
    readonly expiresAt: number;
  } | null;
  readonly connections: number;
  /** 主机侧自部署 Relay 隧道状态；未配置或未开启时为 `disabled`。 */
  readonly relayState: RemoteRelayState;
  /** 最近一次 Relay 连接失败原因码（仅固定枚举，不含密钥或路由原文）。 */
  readonly relayError?: string;
}

/** 主进程 → agent-host 远程专用端口上的全部请求体。 */ export const REMOTE_HOST_REQUEST =
  z.discriminatedUnion('kind', [
    RemoteConnectionBind,
    RemoteConnectionUnbind,
    RemoteCall,
    RemoteGrantsSync,
  ]);
export type RemoteHostRequest = z.infer<typeof REMOTE_HOST_REQUEST>;

/** bind 的判定结果：已授权、等待本机确认配对，或明确拒绝。 */
export const REMOTE_BIND_RESULT = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('authorized'),
      /** 本次授权的代际；撤销或收窄权限时递增，旧代请求一律拒绝。 */
      grantGeneration: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      status: z.literal('pairing'),
      pairingId: z.uuid(),
    })
    .strict(),
  z
    .object({
      status: z.literal('rejected'),
      code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    })
    .strict(),
]);
export type RemoteBindResult = z.infer<typeof REMOTE_BIND_RESULT>;

/**
 * agent-host → 主进程的远程事件。
 * `connectionId` 为 null 表示连接级通知（如授权变更或服务即将失效），应广播给全部已认证连接。
 */
export const REMOTE_HOST_EVENT = z
  .object({
    kind: z.literal('event'),
    connectionId: connectionId.nullable(),
    method,
    params: z.unknown(),
  })
  .strict();
export type RemoteHostEvent = z.infer<typeof REMOTE_HOST_EVENT>;

/** 主进程到 agent-host 这一段端口允许出现的全部消息体。 */
export const REMOTE_HOST_CHANNEL = {
  request: REMOTE_HOST_REQUEST,
  event: REMOTE_HOST_EVENT,
} as const;

/** 远程端口上保留给通道生命周期的方法名；业务方法不得占用。 */
export const REMOTE_LIFECYCLE_METHODS: ReadonlySet<string> = new Set(['remote.capabilities']);
