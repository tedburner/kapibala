import { z } from 'zod';
import { TimelineSubscribeResult } from './timeline.js';

/**
 * 远程展示投影：与宿主本地视角同形，但显式收窄。
 *
 * 前置约束：
 * - 主机侧先用本地展示状态生成投影，再把字段逐一映射到这里；正文一律使用已脱敏文本。
 * - 不得出现原始绝对路径、Provider 端点、凭据、环境变量、调用栈或工具内部参数。
 *
 * 设计取舍：这里重新声明一份结构而不复用宿主类型，因为协议包要能在 Hermes 与 Workers 中运行，
 * 不能依赖宿主包；远端只认同这一份更窄的契约，本地视图新增字段不会自动外泄。
 */
const text = z.string();
const displayText = z.string().max(64 * 1024);

/** 图片附件只保留内容寻址元数据，不携带任何字节与本地路径。 */
export const RemoteImageAttachment = z
  .object({
    blobSha256: z.string().regex(/^[0-9a-f]{64}$/),
    mediaType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
    byteLength: z.number().int().nonnegative(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    name: z.string().max(256).optional(),
  })
  .strict();
export type RemoteImageAttachment = z.infer<typeof RemoteImageAttachment>;

/** 工具投影：只留用户判断「它做了什么」所需的字段；执行参数已由主机脱敏。 */
export const RemoteTool = z
  .object({
    callId: z.string().max(256),
    name: z.string().max(256),
    displayName: z.string().max(256),
    invocation: displayText,
    verb: z.string().max(64).optional(),
    chip: z.string().max(512).optional(),
    mono: z.boolean().optional(),
    input: displayText,
    status: z.enum(['running', 'succeeded', 'failed', 'interrupted']),
    result: displayText.optional(),
    durationMs: z.number().nonnegative().optional(),
    elapsedMs: z.number().nonnegative().optional(),
  })
  .strict();
export type RemoteTool = z.infer<typeof RemoteTool>;

/** 文本或工具块；`skillName` 用于把显式技能正文折叠成徽章。 */
export const RemoteBlock = z
  .object({
    id: z.string().max(256),
    kind: z.enum(['text', 'thinking', 'tool', 'image']),
    text: displayText,
    state: z.enum(['streaming', 'completed', 'interrupted']),
    revision: z.number().int().nonnegative(),
    tool: RemoteTool.optional(),
    image: RemoteImageAttachment.optional(),
    skillName: z.string().max(256).optional(),
  })
  .strict();
export type RemoteBlock = z.infer<typeof RemoteBlock>;

export const RemoteUsage = z
  .object({
    promptTokens: z.number().int().nonnegative(),
    completionTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
  })
  .strict();

export const RemoteTurnMeta = z
  .object({
    agentName: z.string().max(256).optional(),
    modelLabel: z.string().max(256).optional(),
    effortLabel: z.string().max(64).optional(),
    modeLabel: z.string().max(64).optional(),
  })
  .strict();

/** 可重建的展示消息；`persisted` 表示这是已观察到的提交事实。 */
export const RemoteMessage = z
  .object({
    id: z.string().max(256),
    role: z.enum(['user', 'assistant', 'system', 'tool']),
    state: z.enum(['streaming', 'completed', 'interrupted']),
    persisted: z.boolean(),
    blocks: z.array(RemoteBlock).max(512),
    usage: RemoteUsage.optional(),
    turnMeta: RemoteTurnMeta.optional(),
  })
  .strict();
export type RemoteMessage = z.infer<typeof RemoteMessage>;

export const RemoteNotice = z
  .object({
    id: z.string().max(256),
    level: z.enum(['info', 'warning', 'error']),
    text: z.string().max(4 * 1024),
  })
  .strict();

export const RemoteOperation = z
  .object({
    id: z.string().max(256),
    phase: z.enum(['idle', 'running', 'cancelling', 'settling']),
    result: z.enum(['completed', 'failed', 'aborted']).optional(),
  })
  .strict();

export const RemoteTodoState = z
  .object({
    items: z
      .array(
        z
          .object({
            id: z.string().max(256),
            title: z.string().max(1_024),
            status: z.enum(['pending', 'in_progress', 'completed', 'cancelled']),
          })
          .strict(),
      )
      .max(256),
    updatedAt: z.number().optional(),
    revision: z.number().int().nonnegative(),
  })
  .strict();

export const RemoteRetryStatus = z
  .object({
    step: z.number().int().nonnegative(),
    attempt: z.number().int().nonnegative(),
    maxRetries: z.number().int().nonnegative(),
    delayMs: z.number().nonnegative(),
    nextRetryAt: z.number(),
    category: z.string().max(128),
    message: z.string().max(4 * 1024),
  })
  .strict();

export const RemoteWorktreeSummary = z
  .object({
    branch: z.string().max(512).optional(),
    baseRef: z.string().max(512).optional(),
  })
  .strict();

export const RemoteDiffSummary = z
  .object({
    added: z.number().int().nonnegative().optional(),
    removed: z.number().int().nonnegative().optional(),
    files: z.number().int().nonnegative().optional(),
  })
  .strict();

/**
 * 一条远程运行的脱敏摘要；不含 Slot、Provider 或任何本地句柄。
 * `runId` 与 `operationId` 是主机生成的权威身份，远端只能原样回传。
 */
export const RemoteRunReceipt = z
  .object({
    workspaceId: z.string().max(256),
    sessionId: z.string().max(256),
    runId: z.string().max(256),
    operationId: z.string().max(256),
    phase: z.enum(['running', 'idle', 'settling', 'cancelling']),
    startedAt: z.number(),
    settledAt: z.number().optional(),
    result: z.enum(['completed', 'failed', 'aborted']).optional(),
    error: z.string().max(512).optional(),
  })
  .strict();
export type RemoteRunReceipt = z.infer<typeof RemoteRunReceipt>;

/** 待审批投影：远端只能看到脱敏目标与主机下发的同一截止时间。 */
export const RemoteApproval = z
  .object({
    approvalId: z.uuid(),
    runId: z.string().max(256),
    toolName: z.string().max(256),
    capabilities: z.array(z.string().max(64)).max(32),
    description: displayText,
    sessionAllowed: z.boolean(),
    projectRuleAllowed: z.boolean(),
    riskClass: z.string().max(64).optional(),
    expiresAt: z.number(),
    /** 脱敏后仍能表达审批目标的展示摘要；空串表示只能回本机审批。 */
    remoteSettleable: z.boolean(),
  })
  .strict();
export type RemoteApproval = z.infer<typeof RemoteApproval>;

/**
 * 会话快照：附着后原子安装的首屏。
 * 前置约束：`sequence` 是主机展示状态水位，后续 `session.event` 的 `seq` 从它之后严格递增。
 */
export const RemoteSnapshot = z
  .object({
    /** 与正文同一读取边界的只读订阅，调用方须追平并恢复后才能消费实时增量。 */
    timeline: TimelineSubscribeResult.optional(),
    hostInstanceId: z.string().max(256),
    controlEpoch: z.number().int().nonnegative(),
    subscriptionId: z.uuid(),
    sessionEpoch: z.number().int().nonnegative(),
    sequence: z.number().int().nonnegative(),
    workspaceId: z.string().max(256),
    workspaceName: z.string().max(256),
    conversationId: z.string().max(256),
    title: z.string().max(512).optional(),
    messages: z.array(RemoteMessage).max(400),
    pendingMessages: z.array(RemoteMessage).max(64),
    order: z.array(z.string().max(256)).max(512),
    operation: RemoteOperation.optional(),
    notices: z.array(RemoteNotice).max(64),
    todos: RemoteTodoState.optional(),
    retryStatus: RemoteRetryStatus.optional(),
    worktree: RemoteWorktreeSummary.optional(),
    diffSummary: RemoteDiffSummary.optional(),
    approvals: z.array(RemoteApproval).max(8),
    /** 更早历史的起点；缺省表示没有更早消息。 */
    historyCursor: z.string().max(512).optional(),
    /** 历史在首屏就被截断（超出条数或字节预算），远端据此显示「更早消息需分页」。 */
    truncated: z.boolean(),
    generatedAt: z.number(),
  })
  .strict();
export type RemoteSnapshot = z.infer<typeof RemoteSnapshot>;
