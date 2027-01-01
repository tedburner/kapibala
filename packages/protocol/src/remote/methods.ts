import { z } from 'zod';
import { REMOTE_LIMITS } from './limits.js';
import {
  RemoteApproval,
  RemoteImageAttachment,
  RemoteMessage,
  RemoteNotice,
  RemoteOperation,
  RemoteRunReceipt,
  RemoteSnapshot,
} from './view.js';

/**
 * 首版远程方法表：方法名、请求与结果一一对应。
 * 前置约束：输入输出都走运行时校验；未知字段默认拒绝，避免两端对同一字段名给出不同含义。
 * 设计取舍：请求与结果分开声明，主机只按本表分发，新增能力必须同时出现在这里和主机白名单。
 */
const id = z.string().min(1).max(256);
const workspaceId = id;
const subscriptionId = z.uuid();
const operationId = z.uuid();

/** `workspace.list`：只返回当前设备获准的工作区。 */
export const WorkspaceListParams = z.object({}).strict();
export const WorkspaceListResult = z
  .object({ workspaces: z.array(z.object({ id, name: z.string().max(256) }).strict()) })
  .strict();

/** `model.list`：当前工作区生效、启用且支持文本输入的模型目录（含厂商分组信息）。 */
export const ModelListParams = z.object({ workspaceId }).strict();
export const ModelCatalogEntry = z
  .object({
    id: id,
    name: z.string().max(256),
    modelName: z.string().max(256).optional(),
    providerKey: z.string().max(128).optional(),
    vendorName: z.string().max(128).optional(),
    supportsVision: z.boolean().optional(),
    supportsThinking: z.boolean().optional(),
  })
  .strict();
export const ModelProviderEntry = z
  .object({ key: z.string().min(1).max(128), name: z.string().min(1).max(128) })
  .strict();
export const ModelListResult = z
  .object({
    /** 白名单投影规范 JSON 的 SHA-256；模型下架或改名都会改变它。 */
    revision: z.string().regex(/^[0-9a-f]{64}$/),
    defaultModelId: id.optional(),
    models: z.array(ModelCatalogEntry).max(512),
    providers: z.array(ModelProviderEntry).max(128).optional(),
  })
  .strict();

/** 外部代理配置候选项（模型、模式或推理档位）。 */
export const RemoteExternalConfigChoice = z
  .object({
    value: z.string().min(1).max(256),
    name: z.string().max(256),
    description: z.string().max(1_024).optional(),
    group: z.string().max(128).optional(),
    supportedThoughtLevels: z.array(z.string().max(64)).max(32).optional(),
    defaultThoughtLevel: z.string().max(64).optional(),
  })
  .strict();

/** 外部代理暴露的可切换配置项（模型/模式/推理档位）。 */
export const RemoteExternalConfigOption = z
  .object({
    id: id,
    name: z.string().max(256),
    category: z.enum(['model', 'mode', 'thought_level']),
    currentValue: z.string().max(256).optional(),
    options: z.array(RemoteExternalConfigChoice).max(256),
  })
  .strict();

/** 外部代理只读目录条目；剥离本机命令路径与环境变量，只保留展示与配置缓存。 */
export const RemoteHarnessEntry = z
  .object({
    id: id,
    name: z.string().max(256),
    transport: z.enum(['acp', 'claude-cli', 'codex-app-server', 'pi-rpc']),
    cachedConfigOptions: z.array(RemoteExternalConfigOption).max(16).optional(),
    cachedConfigUpdatedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type RemoteHarnessEntry = z.infer<typeof RemoteHarnessEntry>;

/** `harness.list`：主机已启用的 ACP / CLI 外部代理目录。 */
export const HarnessListParams = z.object({}).strict();
export const HarnessListResult = z
  .object({
    harnesses: z.array(RemoteHarnessEntry).max(64),
  })
  .strict();

/** `session.create`：在授权工作区创建一条新原生会话；可选指定初始模型。 */
export const SessionCreateParams = z
  .object({
    workspaceId,
    modelId: id.optional(),
    modelRevision: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict()
  .refine(
    (value) => (value.modelId === undefined) === (value.modelRevision === undefined),
    'MODEL_SELECTION_INCOMPLETE',
  );
export const SessionCreateResult = z
  .object({
    workspaceId,
    conversationId: id,
  })
  .strict();

/** `run.cancel`：中断当前附着原生会话的在途运行。 */
export const RunCancelParams = z.object({ subscriptionId }).strict();
export const RunCancelResult = z.object({ cancelled: z.boolean() }).strict();

/** `session.rename` / `session.pin` / `session.delete`：原生会话基础管理。 */
export const SessionRenameParams = z
  .object({
    workspaceId,
    conversationId: id,
    title: z.string().trim().min(1).max(200),
  })
  .strict();
export const SessionRenameResult = z.object({}).strict();

export const SessionPinParams = z
  .object({
    workspaceId,
    conversationId: id,
    pinned: z.boolean(),
  })
  .strict();
export const SessionPinResult = z.object({}).strict();

export const SessionDeleteParams = z
  .object({
    workspaceId,
    conversationId: id,
  })
  .strict();
export const SessionDeleteResult = z.object({}).strict();

/** 外部代理会话摘要（不含本机路径）。 */
export const RemoteExternalSessionSummary = z
  .object({
    id: id,
    harnessId: id,
    harnessName: z.string().max(256),
    transport: z.enum(['acp', 'claude-cli', 'codex-app-server', 'pi-rpc']),
    title: z.string().max(512),
    status: z.enum([
      'starting',
      'idle',
      'running',
      'waiting_approval',
      'cancelling',
      'ended',
      'failed',
    ]),
    canContinue: z.boolean(),
    pendingApprovalCount: z.number().int().nonnegative(),
    modelLabel: z.string().max(256).optional(),
    modeLabel: z.string().max(128).optional(),
    thoughtLevelLabel: z.string().max(128).optional(),
    createdAt: z.number(),
    updatedAt: z.number(),
    lastError: z.string().max(1_024).optional(),
  })
  .strict();
export type RemoteExternalSessionSummary = z.infer<typeof RemoteExternalSessionSummary>;

/** 外部代理待审批卡片投影，保留底层选项列表。 */
export const RemoteExternalApproval = z
  .object({
    approvalId: id,
    sessionId: id,
    toolCallId: id,
    toolTitle: z.string().max(256),
    target: z.string().max(512).optional(),
    warning: z.string().max(1_024).optional(),
    options: z
      .array(
        z
          .object({
            optionId: id,
            label: z.string().max(256),
            kind: z.string().max(64),
          })
          .strict(),
      )
      .max(16),
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
export type RemoteExternalApproval = z.infer<typeof RemoteExternalApproval>;

/** 外部代理会话完整快照投影（复用 `RemoteMessage` 与 `RemoteOperation`）。 */
export const RemoteExternalSnapshot = z
  .object({
    subscriptionId: subscriptionId.optional(),
    session: RemoteExternalSessionSummary,
    sequence: z.number().int().nonnegative(),
    messages: z.array(RemoteMessage).max(512),
    operation: RemoteOperation.optional(),
    approvals: z.array(RemoteExternalApproval).max(32),
    notices: z.array(RemoteNotice).max(64),
    configOptions: z.array(RemoteExternalConfigOption).max(16).optional(),
  })
  .strict();
export type RemoteExternalSnapshot = z.infer<typeof RemoteExternalSnapshot>;

/** `external.list`：列出授权工作区内的外部代理会话。 */
export const ExternalListParams = z.object({ workspaceId }).strict();
export const ExternalListResult = z
  .object({
    items: z.array(RemoteExternalSessionSummary).max(100),
  })
  .strict();

/** `external.open`：在授权工作区启动一条外部代理（ACP/CLI）会话并附着订阅。 */
export const ExternalOpenParams = z
  .object({
    deltas: z.literal(true).optional(),
    workspaceId,
    harnessId: id,
    prompt: z.string().min(1).optional(),
    modelId: id.optional(),
    modeId: id.optional(),
    thoughtLevel: id.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.prompt === undefined ||
      new TextEncoder().encode(value.prompt).length <= REMOTE_LIMITS.textBytes,
    'TEXT_TOO_LARGE',
  );

/** `external.attach`：附着已有外部代理会话并订阅其快照更新。 */
export const ExternalAttachParams = z
  .object({ workspaceId, sessionId: id, deltas: z.literal(true).optional() })
  .strict();

/** `external.prompt`：向已附着的外部代理会话发送一轮文字输入。 */
export const ExternalPromptParams = z
  .object({
    operationId: operationId.optional(),
    subscriptionId,
    text: z.string().min(1),
    configOverrides: z
      .object({
        modelId: id.optional(),
        modeId: id.optional(),
        thoughtLevel: id.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (value) => new TextEncoder().encode(value.text).length <= REMOTE_LIMITS.textBytes,
    'TEXT_TOO_LARGE',
  );

/** `external.setConfig`：实时切换外部代理会话的模型/模式/推理档位。 */
export const ExternalSetConfigParams = z
  .object({
    subscriptionId,
    configId: id,
    category: z.enum(['model', 'mode', 'thought_level']),
    value: id,
  })
  .strict();

/** `external.approve`：结算外部代理审批请求。 */
export const ExternalApproveParams = z
  .object({
    operationId: operationId.optional(),
    subscriptionId,
    approvalId: id,
    optionId: id.optional(),
    cancel: z.boolean().optional(),
  })
  .strict();
export const ExternalApproveResult = z.object({ settled: z.boolean() }).strict();

/** `external.cancel` / `external.delete`：取消外部代理运行与删除外部代理会话。 */
export const ExternalCancelParams = z.object({ subscriptionId }).strict();
export const ExternalCancelResult = z.object({ cancelled: z.boolean() }).strict();
export const ExternalDeleteParams = z.object({ workspaceId, sessionId: id }).strict();
export const ExternalDeleteResult = z.object({ deleted: z.boolean() }).strict();

/** `external.quota`：按需查询外部代理额度摘要。 */
export const ExternalQuotaParams = z.object({ harnessId: id }).strict();

/** `session.archive`：归档授权工作区内的原生会话。 */
export const SessionArchiveParams = z.object({ workspaceId, conversationId: id }).strict();
export const SessionArchiveResult = z.object({}).strict();

/** `session.setPermissionMode`：在远程安全边界内切换审批模式（禁止远端直接提权至 FullAccess）。 */
export const SessionSetPermissionModeParams = z
  .object({
    subscriptionId,
    mode: z.enum(['Approval', 'Plan']),
  })
  .strict();
export const SessionSetPermissionModeResult = z
  .object({
    mode: z.enum(['Approval', 'Plan']),
  })
  .strict();

/**
 * `workspace.listFiles` / `workspace.readFile`：沙箱内只读浏览主机工作区文件。
 * 前置约束：`worktreeId` 与宿主契约同名可选字段对齐，传入时由宿主做归属与链接验真后再访问受管工作树。
 */
export const WorkspaceListFilesParams = z
  .object({
    workspaceId,
    query: z.string().max(256).optional(),
    worktreeId: id.optional(),
  })
  .strict();
export const WorkspaceListFilesResult = z
  .object({
    files: z.array(z.string().max(512)).max(200),
  })
  .strict();

export const WorkspaceReadFileParams = z
  .object({
    workspaceId,
    path: z.string().min(1).max(512),
    worktreeId: id.optional(),
  })
  .strict();
export const WorkspaceReadFileResult = z
  .object({
    path: z.string().max(512),
    content: z.string().max(512 * 1024),
    truncated: z.boolean().optional(),
  })
  .strict();

/** `media.stageBlob` / `media.stageWorkspaceFile`：暂存图片附件并返回内容寻址元数据。 */
export const MediaStageBlobParams = z
  .object({
    base64: z
      .string()
      .min(1)
      .max(16 * 1024 * 1024),
    name: z.string().max(256).optional(),
  })
  .strict();

export const MediaStageWorkspaceFileParams = z
  .object({
    workspaceId,
    relativePath: z.string().min(1).max(512),
  })
  .strict();

/** `reference.candidates` / `reference.search`：`@` 历史会话引用候选与全文检索。 */
const referenceScopeFields = {
  workspaceId,
  offset: z.number().int().nonnegative().optional(),
  scope: z.enum(['current', 'trusted']).optional(),
  excludeSessionId: id.optional(),
};
export const ReferenceCandidatesParams = z
  .object({ ...referenceScopeFields, limit: z.number().int().positive().max(100).optional() })
  .strict();
export const ReferenceSearchParams = z
  .object({
    ...referenceScopeFields,
    query: z.string().min(1).max(256),
    limit: z.number().int().positive().max(50).optional(),
  })
  .strict();

/**
 * `checkpoint.list` / `checkpoint.diff`：只读查看会话检查点与磁盘变更 Diff。
 * 前置约束：参数字段必须与宿主 `desktop/shared/contracts.ts` 的同名契约保持一致（检查点以 `ordinal`
 * 定位，不存在 `checkpointId`）；两端字段集合由契约一致性测试逐方法比对，新增字段须两端同步。
 */
export const CheckpointListParams = z
  .object({
    workspaceId,
    sessionId: id.optional(),
    conversationId: id.optional(),
    externalSessionId: id.optional(),
  })
  .strict();

export const CheckpointDiffParams = z
  .object({
    workspaceId,
    sessionId: id.optional(),
    conversationId: id.optional(),
    externalSessionId: id.optional(),
    ordinal: z.number().int().nonnegative().optional(),
    fromOrdinal: z.number().int().nonnegative().optional(),
    toOrdinal: z.number().int().nonnegative().optional(),
    includeLiveWorktree: z.boolean().optional(),
  })
  .strict();

/** `session.list`：只列原生 Kapibala 会话，按主机活动时间排序。 */
export const SessionListParams = z
  .object({
    workspaceId,
    page: z.number().int().positive().max(10_000).optional(),
  })
  .strict();
export const SessionSummary = z
  .object({
    conversationId: id,
    title: z.string().max(512),
    lastActivityAt: z.number(),
    messageCount: z.number().int().nonnegative(),
    pinned: z.boolean(),
    /** 只表达「有运行在推进」；具体阶段由附着后的快照给出。 */
    running: z.boolean(),
    approvalCount: z.number().int().nonnegative(),
  })
  .strict();
export const SessionListResult = z
  .object({
    page: z.number().int().positive(),
    pages: z.number().int().positive(),
    total: z.number().int().nonnegative(),
    items: z.array(SessionSummary).max(REMOTE_LIMITS.sessionPage),
  })
  .strict();

/** 默认仅浏览历史。主动请求时间线时可按订阅语义打开槽位，旧客户端仍只接收原有快照。 */
export const SessionAttachParams = z.strictObject({
  workspaceId,
  conversationId: id,
  withTimeline: z.literal(true).optional(),
});
export const SessionAttachResult = RemoteSnapshot;

/** `session.detach`：释放该订阅，幂等。 */
export const SessionDetachParams = z.object({ subscriptionId }).strict();
export const SessionDetachResult = z.object({}).strict();

/** `session.history`：按主机生成的游标读取更早的已落盘消息。 */
export const SessionHistoryParams = z
  .object({ subscriptionId, cursor: z.string().min(1).max(512) })
  .strict();
export const SessionHistoryResult = z
  .object({
    messages: z.array(RemoteMessage).max(REMOTE_LIMITS.pageMessages),
    nextCursor: z.string().max(512).optional(),
  })
  .strict();

/** `message.send`：追加一轮；显式选模型时必须同时给出目录修订号；可选附带已暂存图片附件。 */
export const MessageSendParams = z
  .object({
    subscriptionId,
    operationId,
    text: z.string().min(1),
    modelId: id.optional(),
    modelRevision: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    attachments: z.array(RemoteImageAttachment).max(8).optional(),
  })
  .strict()
  .refine(
    (value) => new TextEncoder().encode(value.text).length <= REMOTE_LIMITS.textBytes,
    'TEXT_TOO_LARGE',
  )
  .refine(
    (value) => (value.modelId === undefined) === (value.modelRevision === undefined),
    'MODEL_SELECTION_INCOMPLETE',
  );
export const MessageSendResult = RemoteRunReceipt;

/** `operation.get`：网络中断后的结果确认；未知操作显式返回 UNKNOWN。 */
export const OperationGetParams = z.object({ subscriptionId, operationId }).strict();
export const OperationGetResult = z
  .object({
    status: z.enum(['accepted', 'unknown']),
    receipt: RemoteRunReceipt.optional(),
  })
  .strict();

/** `approval.reply`：只接受一次性决定，复用主机统一截止时间与结算点。 */
export const ApprovalReplyParams = z
  .object({
    operationId: operationId.optional(),
    subscriptionId,
    approvalId: z.uuid(),
    runId: z.string().min(1).max(256),
    choice: z.enum(['allow_once', 'deny_once']),
  })
  .strict();
export const ApprovalReplyResult = z.object({ settled: z.boolean() }).strict();

/** 事件负载：服务换代、工作区摘要变化、模型目录变化与会话增量。 */
export const ServiceInvalidatedEvent = z
  .object({
    hostInstanceId: z.string().max(256),
    controlEpoch: z.number().int().nonnegative(),
    reason: z.string().max(64),
  })
  .strict();

/** 目录变化独立于单项目摘要，空目录也能通知已连接设备刷新。 */
export const WorkspaceListChangedEvent = z
  .object({ revision: z.number().int().nonnegative() })
  .strict();

export const WorkspaceSummaryChangedEvent = z
  .object({ workspaceId, revision: z.number().int().nonnegative() })
  .strict();

export const ModelChangedEvent = z
  .object({ workspaceId, revision: z.string().regex(/^[0-9a-f]{64}$/) })
  .strict();

/**
 * 会话增量。
 * `event` 是主机已验收的展示事件；协议层只保证它是对象与水位单调，
 * 具体形状由两端共享的展示归约器负责，避免把宿主内部类型固化进网络契约。
 */
export const SessionEventPayload = z
  .object({
    sessionEpoch: z.number().int().nonnegative(),
    seq: z.number().int().nonnegative(),
    event: z.record(z.string(), z.unknown()),
  })
  .strict();

export const ApprovalRequestedEvent = z.object({ approval: RemoteApproval }).strict();
export const ApprovalClosedEvent = z
  .object({ approvalId: z.uuid(), reason: z.enum(['resolved', 'timeout', 'aborted']) })
  .strict();
export const RunChangedEvent = z.object({ receipt: RemoteRunReceipt }).strict();

/** 远程方法名；主机白名单与访问端能力协商共用这一份字面量。 */
export const REMOTE_METHODS = Object.freeze({
  remoteCapabilities: 'remote.capabilities',
  timelineSubscribe: 'timeline.subscribe',
  timelineUnsubscribe: 'timeline.unsubscribe',
  timelineFetch: 'timeline.fetch',
  timelineResume: 'timeline.resume',
  timelineHistory: 'timeline.history',
  workspaceList: 'workspace.list',
  workspaceListFiles: 'workspace.listFiles',
  workspaceReadFile: 'workspace.readFile',
  modelList: 'model.list',
  harnessList: 'harness.list',
  sessionList: 'session.list',
  sessionCreate: 'session.create',
  sessionAttach: 'session.attach',
  sessionDetach: 'session.detach',
  sessionHistory: 'session.history',
  sessionRename: 'session.rename',
  sessionPin: 'session.pin',
  sessionArchive: 'session.archive',
  sessionDelete: 'session.delete',
  sessionSetPermissionMode: 'session.setPermissionMode',
  messageSend: 'message.send',
  runCancel: 'run.cancel',
  operationGet: 'operation.get',
  approvalReply: 'approval.reply',
  mediaStageBlob: 'media.stageBlob',
  mediaStageWorkspaceFile: 'media.stageWorkspaceFile',
  referenceCandidates: 'reference.candidates',
  referenceSearch: 'reference.search',
  checkpointList: 'checkpoint.list',
  checkpointDiff: 'checkpoint.diff',
  externalList: 'external.list',
  externalOpen: 'external.open',
  externalAttach: 'external.attach',
  externalPrompt: 'external.prompt',
  externalSetConfig: 'external.setConfig',
  externalApprove: 'external.approve',
  externalCancel: 'external.cancel',
  externalDelete: 'external.delete',
  externalQuota: 'external.quota',
  botsList: 'bots.list',
  botsGetSummary: 'bots.getSummary',
} as const);
export type RemoteMethodName = (typeof REMOTE_METHODS)[keyof typeof REMOTE_METHODS];
