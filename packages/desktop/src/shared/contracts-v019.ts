import { z } from 'zod';
import type {
  RemoteRelayProbeResult,
  RemoteSharingPatch,
  RemoteStatus,
} from './remote-contracts.js';
import type {
  RemoteHostList,
  RemoteLinkPhase,
  RemoteWindowBinding,
  RemoteWindowMessage,
  RemoteWindowMethod,
} from './remote-window.js';

const empty = z.object({}).strict();

const automationModeSchema = z.enum(['Approval', 'Plan', 'Auto']);
const automationIsolationSchema = z.enum(['none', 'worktree']);
const automationScheduleSchema = z.union([
  z.object({ kind: z.literal('manual') }).strict(),
  z.object({ kind: z.literal('once'), runAt: z.number().int().positive() }).strict(),
  z.object({ kind: z.literal('hourly'), minuteOffset: z.number().int().min(0).max(59) }).strict(),
  z
    .object({
      kind: z.literal('daily'),
      hour: z.number().int().min(0).max(23),
      minute: z.number().int().min(0).max(59),
    })
    .strict(),
  z
    .object({
      kind: z.literal('weekly'),
      weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
      hour: z.number().int().min(0).max(23),
      minute: z.number().int().min(0).max(59),
    })
    .strict(),
  z.object({ kind: z.literal('cron'), expression: z.string().min(5).max(120) }).strict(),
]);
const automationTaskSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    workspaceRoot: z.string(),
    prompt: z.string(),
    scheduleSummary: z.string(),
    cronExpression: z.string().optional(),
    enabled: z.boolean(),
    mode: automationModeSchema,
    isolation: automationIsolationSchema,
    nextRunAt: z.number().optional(),
  })
  .strict();

const automationRunSchema = z
  .object({
    runId: z.string(),
    taskId: z.string(),
    trigger: z.enum(['schedule', 'manual']),
    status: z.enum([
      'queued',
      'running',
      'completed',
      'failed',
      'interrupted',
      'skipped_overlap',
      'missed',
    ]),
    startedAt: z.number(),
    finishedAt: z.number().optional(),
    sessionId: z.string().optional(),
    error: z.string().optional(),
  })
  .strict();

/** v0.1.9 新增桌面 RPC 请求参数 Schema 切片。 */
export const V019_PARAMS = {
  'sandbox.status': empty,
  'automation.list': empty,
  'automation.create': z
    .object({
      name: z.string().min(1).max(120),
      workspaceRoot: z.string().min(1),
      /** 兼容旧调用方的 5 段 Cron 简写；与 `schedule` 二选一。 */
      cronExpression: z.string().min(5).max(120).optional(),
      schedule: automationScheduleSchema.optional(),
      timezone: z.string().min(1).max(64).optional(),
      prompt: z.string().min(1).max(16_000),
      mode: automationModeSchema.optional(),
      isolation: automationIsolationSchema.optional(),
      modelProfileId: z.string().min(1).max(200).optional(),
      maxTurns: z.number().int().min(1).max(500).optional(),
    })
    .strict()
    .refine((value) => value.cronExpression !== undefined || value.schedule !== undefined, {
      message: 'automation.create requires cronExpression or schedule',
    }),
  'automation.update': z
    .object({
      id: z.string().min(1),
      enabled: z.boolean().optional(),
      name: z.string().min(1).max(120).optional(),
      prompt: z.string().min(1).max(16_000).optional(),
      mode: automationModeSchema.optional(),
      isolation: automationIsolationSchema.optional(),
    })
    .strict(),
  'automation.delete': z.object({ id: z.string().min(1) }).strict(),
  'automation.runNow': z.object({ id: z.string().min(1) }).strict(),
  'automation.history': z.object({ taskId: z.string().min(1).optional() }).strict(),
  'mcp.oauthStatus': z
    .object({
      serverKey: z.string().min(1),
      endpointUrl: z.string().url(),
    })
    .strict(),
  'mcp.oauthLogin': z
    .object({
      serverKey: z.string().min(1),
      endpointUrl: z.string().url(),
      clientId: z.string().optional(),
      callbackPort: z.number().int().min(1).max(65535).optional(),
    })
    .strict(),
  'mcp.oauthLogout': z
    .object({
      serverKey: z.string().min(1),
      endpointUrl: z.string().url(),
    })
    .strict(),
} as const;

/** v0.1.9 新增桌面 RPC 返回结果 Schema 切片。 */
export const V019_RESULTS = {
  'sandbox.status': z
    .object({
      available: z.boolean(),
      kind: z.enum(['seatbelt', 'bwrap', 'windows-mxc', 'none']),
      supportsNetworkIsolation: z.boolean(),
      reason: z.string().optional(),
    })
    .strict(),
  'automation.list': z.object({ tasks: z.array(automationTaskSchema) }).strict(),
  'automation.create': z.object({ task: automationTaskSchema }).strict(),
  'automation.update': z.object({ task: automationTaskSchema }).strict(),
  'automation.delete': z.object({ deleted: z.boolean() }).strict(),
  'automation.runNow': z
    .object({
      status: z.enum(['started', 'duplicate', 'worktree_limit']),
      run: automationRunSchema.optional(),
    })
    .strict(),
  'automation.history': z.object({ runs: z.array(automationRunSchema) }).strict(),
  'mcp.oauthStatus': z
    .object({
      state: z.enum(['authorized', 'expiring_soon', 'needs_auth', 'issuer_changed']),
      issuer: z.string().optional(),
      expiresAt: z.number().optional(),
    })
    .strict(),
  'mcp.oauthLogin': z
    .object({
      authorizeUrl: z.string(),
      issuer: z.string(),
      state: z.enum(['authorized', 'needs_auth']),
    })
    .strict(),
  'mcp.oauthLogout': z.object({ removed: z.boolean() }).strict(),
} as const;

/** v0.1.9 挂载到 `window.kapibala` 的可选扩展分组类型。 */
export interface V019DesktopApiExtension {
  sandbox?: {
    status: () => Promise<z.infer<(typeof V019_RESULTS)['sandbox.status']>>;
  };
  automation?: {
    list: () => Promise<z.infer<(typeof V019_RESULTS)['automation.list']>>;
    create: (
      params: z.infer<(typeof V019_PARAMS)['automation.create']>,
    ) => Promise<z.infer<(typeof V019_RESULTS)['automation.create']>>;
    update: (
      params: z.infer<(typeof V019_PARAMS)['automation.update']>,
    ) => Promise<z.infer<(typeof V019_RESULTS)['automation.update']>>;
    delete: (
      params: z.infer<(typeof V019_PARAMS)['automation.delete']>,
    ) => Promise<z.infer<(typeof V019_RESULTS)['automation.delete']>>;
    runNow: (
      params: z.infer<(typeof V019_PARAMS)['automation.runNow']>,
    ) => Promise<z.infer<(typeof V019_RESULTS)['automation.runNow']>>;
    history: (
      params?: z.infer<(typeof V019_PARAMS)['automation.history']>,
    ) => Promise<z.infer<(typeof V019_RESULTS)['automation.history']>>;
  };
  /**
   * 远程访问：全部请求经固定 IPC 通道进入主进程，页面不改写监听地址或端口。
   * 前置约束：只有打开共享开关后才会监听；每次调用都返回最新状态，页面无需自行合并。
   */
  remote: {
    status: () => Promise<RemoteStatus>;
    enable: () => Promise<RemoteStatus>;
    disable: () => Promise<RemoteStatus>;
    /** 签发一张单次邀请；重复调用会作废上一张。 */
    invite: () => Promise<RemoteStatus>;
    approvePairing: (pairingId: string) => Promise<RemoteStatus>;
    denyPairing: (pairingId: string) => Promise<RemoteStatus>;
    revoke: (deviceKey: string) => Promise<RemoteStatus>;
    updateSharing: (patch: RemoteSharingPatch) => Promise<RemoteStatus>;
    /** 检测自部署 Relay `GET /healthz` 存活与协议版本，不发送任何凭据。 */
    probeRelay: (url: string) => Promise<RemoteRelayProbeResult>;
    /** 订阅主进程推送的状态变化（配对请求、连接数、共享开关）；返回取消函数。 */
    onStatus: (listener: (status: RemoteStatus) => void) => () => void;
    /** 已配对主机列表（访问端视角）：配对记录 + 当前连接阶段。 */
    hosts: () => Promise<RemoteHostList>;
    /** 用邀请链接发起配对；握手与人工确认在后台进行，进度经 `onHosts` 推送。 */
    pairHost: (link: string) => Promise<RemoteHostList>;
    connectHost: (hostId: string) => Promise<RemoteHostList>;
    forgetHost: (hostId: string) => Promise<RemoteHostList>;
    /** 打开该主机的远程窗口；已有窗口时只聚焦。 */
    openWindow: (hostId: string) => Promise<RemoteHostList>;
    /** 在主窗口内切换到指定远端主机：主进程经专用 MessagePort 投递白名单通道，不暴露密钥。 */
    attachHost?: (hostId: string) => Promise<RemoteWindowBinding>;
    /** 切回本机视图：释放主窗口的远程端口与订阅，保持后台连接在线。 */
    detachHost?: () => Promise<void>;
    /** 主窗口内远程端口业务调用（由主进程白名单二次校验）。 */
    callHost?: (method: RemoteWindowMethod, params: unknown) => Promise<unknown>;
    /** 主窗口内请求重连当前已附着的远端主机。 */
    reconnectHost?: () => void;
    /** 订阅主窗口内远程端口事件；返回取消函数。 */
    onHostEvent?: (listener: (message: RemoteWindowMessage) => void) => () => void;
    /** 订阅主窗口内远程端口阶段变化；返回取消函数。 */
    onHostPhase?: (listener: (phase: RemoteLinkPhase, reason?: string) => void) => () => void;
    /** 订阅出站主机状态变化；返回取消函数。 */
    onHosts: (listener: (list: RemoteHostList) => void) => () => void;
  };
  mcpOAuth?: {
    status: (
      params: z.infer<(typeof V019_PARAMS)['mcp.oauthStatus']>,
    ) => Promise<z.infer<(typeof V019_RESULTS)['mcp.oauthStatus']>>;
    login: (
      params: z.infer<(typeof V019_PARAMS)['mcp.oauthLogin']>,
    ) => Promise<z.infer<(typeof V019_RESULTS)['mcp.oauthLogin']>>;
    logout: (
      params: z.infer<(typeof V019_PARAMS)['mcp.oauthLogout']>,
    ) => Promise<z.infer<(typeof V019_RESULTS)['mcp.oauthLogout']>>;
  };
}
