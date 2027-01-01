import { z } from 'zod';
import { botParams, botResult } from './bots-contracts.js';
import {
  type V0114DesktopApiExtension,
  V0114_PARAMS,
  V0114_RESULTS,
  archivedSessionPreviewSchema as archivedSessionPreview,
} from './contracts-v0114.js';
import { type V0115DesktopApiExtension, V0115_PARAMS, V0115_RESULTS } from './contracts-v0115.js';
import {
  type DesktopCollaborationAgentRef,
  type DesktopCollaborationFinding,
  type DesktopCollaborationReviewReport,
  type DesktopCollaborationRun,
  type DesktopCollaborationTarget,
  type DesktopCollaborationUpdateEvent,
  type DesktopInlineCollaborationIntent,
  type DesktopReferenceSelection,
  type V0116DesktopApiExtension,
  V0116_PARAMS,
  V0116_RESULTS,
  collaborationUpdatedNotificationSchema,
  inlineCollaborationIntentSchema,
  v0116ReferenceSelectionSchema,
} from './contracts-v0116.js';
import { swarmRequest, swarmResponse } from './swarm-contracts.js';
import { projectChanged, projectRequest, projectView } from './v0119-contracts.js';
export type {
  DesktopCollaborationAgentRef,
  DesktopCollaborationFinding,
  DesktopCollaborationReviewReport,
  DesktopCollaborationRun,
  DesktopCollaborationTarget,
  DesktopCollaborationUpdateEvent,
  DesktopInlineCollaborationIntent,
  DesktopReferenceSelection,
};
import { type V019DesktopApiExtension, V019_PARAMS, V019_RESULTS } from './contracts-v019.js';
import {
  type DesktopPreferences,
  DesktopPreferencesSchema,
  InspectionSchema,
  RuntimeSnapshotSchema,
  workspaceSortSchema,
} from './observations.js';
import type { PickedPreviewElement } from './preview-picker.js';
import {
  type V0118DesktopApiExtension,
  V0118_NOTIFICATIONS,
  V0118_PARAM_SCHEMAS,
  V0118_RESULT_SCHEMAS,
} from './v0118-contracts.js';
export { DesktopPreferencesSchema, type DesktopPreferences };
/** 桌面固定编码预算；不接受页面或环境变量扩大上限。 */
export const LIMITS = Object.freeze({
  frame: 1024 * 1024,
  snapshot: 8 * 1024 * 1024,
  chunk: 256 * 1024,
  dataWindow: 4 * 1024 * 1024,
  controlWindow: 64 * 1024,
  requests: 64,
  sessions: 8,
  runs: 4,
  approvals: 128,
  operations: 1024,
  history: 64 * 1024 * 1024,
  /** 单个代码/参数/结果文本的最大展示字符数（UTF-16 单元）；只约束渲染，不截断落盘数据。 */
  displayBudget: 64 * 1024,
  requestTimeout: 30_000,
  /** 外部代理首次会话握手总预算（覆盖冷启动自解压与 authenticate）。 */
  externalOpenTimeout: 65_000,
  /** 安装包流式下载的 RPC 总预算（空闲断连另由主进程 60s 看门狗逐块拦截，不得被常规 30s RPC 超时截断）。 */
  downloadTimeout: 30 * 60_000,
  approvalTimeout: 120_000,
});
const id = z.string().min(1).max(256);
const text = z.string();
const empty = z.object({}).strict();
const session = z.object({ workspaceId: id, sessionId: id }).strict();
const theme = z.enum(['light', 'dark', 'system']);
const mode = z.enum(['Approval', 'Plan', 'Auto', 'FullAccess']);
const role = z.enum(['default', 'planning', 'execution', 'fast']);
const modelPricing = z
  .object({
    currency: z.enum(['CNY', 'USD']),
    inputPerMillion: z.number().nonnegative(),
    outputPerMillion: z.number().nonnegative(),
    cacheReadPerMillion: z.number().nonnegative().optional(),
    cacheWritePerMillion: z.number().nonnegative().optional(),
  })
  .strict();

const profile = z
  .object({
    id: id.regex(/^[a-zA-Z0-9._-]+$/),
    name: z.string().min(1).max(128),
    provider: z.enum(['openai-compatible', 'openai-responses', 'anthropic']),
    modelName: z.string().min(1).max(256),
    baseURL: z.url().refine((url) =>
      (() => {
        const parsed = new URL(url);
        return (
          ['http:', 'https:'].includes(parsed.protocol) &&
          !parsed.username &&
          !parsed.password &&
          !parsed.search &&
          !parsed.hash
        );
      })(),
    ),
    apiKeyEnv: z.string().max(128),
    /** 自定义厂商展示名；内置模型缺省，填写后桌面左栏按该名称独立成组。 */
    vendorName: z.string().max(64).optional(),
    /** 停用态：只影响选择入口，缺省视为启用。 */
    disabled: z.boolean().optional(),
    contextWindow: z.number().int().positive().max(10_000_000).optional(),
    maxOutputTokens: z.number().int().positive().max(10_000_000).optional(),
    supportsThinking: z.boolean().optional(),
    supportsVision: z.boolean().optional(),
    pricing: modelPricing.optional(),
  })
  .strict();
/** 输入 Profile 不含已有密钥；凭证仅通过专用提交入口接收。 */
export const ProfileDraftSchema = profile;
/** 白名单 Profile 字段，不能以序列化原始设置代替公共目录。 */
export type ProfileDraft = z.infer<typeof profile>;
const credential = z
  .object({
    configured: z.boolean(),
    source: z.enum(['none', 'inline', 'shared', 'env', 'family-env']),
    group: text,
    env: text.optional(),
    fromProfileId: text.optional(),
  })
  .strict();
const publicProfile = profile.extend({
  effectiveBaseURL: z.string(),
  builtin: z.boolean(),
  /** 读投影恒返回布尔，页面不必再判 undefined。 */
  disabled: z.boolean(),
  /** 归属范围：global 可在设置页管理；project 来自项目级配置，页面只读展示、不提供操作入口。 */
  scope: z.enum(['global', 'project']),
  /** 厂商分组键，与 providers[].key 同源（detectProviderFamily / 'custom'）；页面据此把模型归入左侧厂商列表。 */
  providerKey: z.string(),
  credential,
});
const settings = z
  .object({
    noAuthEnv: id,
    profiles: z.array(publicProfile),
    defaultModel: id,
    routing: z.record(z.string(), z.string()),
    /** 新建会话的默认审批档位；FullAccess 不会出现在全局默认里。 */
    permissionMode: mode,
    providers: z.array(
      z.object({ key: text, name: text, description: text, custom: z.boolean() }).strict(),
    ),
    projectOverride: z.boolean(),
  })
  .strict();
/** 项目名称只作显示别名，不能包含控制字符，不参与目录、信任或历史桶身份。 */
export const ProjectNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((value) =>
    Array.from(value).every(
      (character) => character.charCodeAt(0) > 31 && character.charCodeAt(0) !== 127,
    ),
  );
const workspace = z
  .object({
    id,
    kind: z.enum(['default', 'project']),
    name: text,
    root: text,
    trusted: z.boolean(),
    trustToken: id,
    recentId: id.optional(),
    createdAt: z.number().optional(),
  })
  .strict();
const error = z.object({ code: z.string().max(100), message: z.string().max(2000) }).strict();
/** 错误只输出稳定业务码和安全说明，不携带 stack 或内部 cause。 */
export type DesktopError = z.infer<typeof error>;
/** 多模态栅格图片 MIME 枚举（拒绝 PDF / SVG 二进制直传）。 */
const imageMediaTypeSchema = z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** 内容寻址图片附件展示元数据（零 Base64）。 */
const imageAttachmentSchema = z
  .object({
    blobSha256: z.string().regex(/^[a-f0-9]{64}$/),
    mediaType: imageMediaTypeSchema,
    byteLength: z
      .number()
      .int()
      .positive()
      .max(10 * 1024 * 1024),
    width: z.number().int().positive().max(65_535).optional(),
    height: z.number().int().positive().max(65_535).optional(),
    name: z.string().max(256).optional(),
    sourcePath: z.string().max(1024).optional(),
  })
  .strict();

/** 工具产物只投影宿主已按允许根校验过的图片；路径与扩展名都是宿主下发值。 */
const artifact = z
  .object({
    kind: z.literal('image'),
    path: text,
    ext: text,
    /** 宿主观察到的大小（字节）；缺省表示未取得，渲染层按普通图片尝试读取。 */
    size: z.number().optional(),
  })
  .strict();
const tool = z
  .object({
    callId: id,
    name: text,
    /** 显示名（host 层解析的中文短名 / MCP 归一名）；只影响 UI，不参与权限判定。 */
    displayName: text,
    invocation: text,
    /** 动作动词与唯一对象 chip；缺省时渲染层退回 invocation。 */
    verb: text.optional(),
    chip: text.optional(),
    mono: z.boolean().optional(),
    input: text,
    status: z.enum(['running', 'succeeded', 'failed', 'interrupted']),
    result: text.optional(),
    durationMs: z.number().optional(),
    resultMessageId: text.optional(),
    elapsedMs: z.number().optional(),
    outputBytes: z.number().optional(),
    /** 缺省表示本次调用不投影产物；失败终态与非图片扩展一律缺省（SVG 纳入图片）。 */
    artifacts: z.array(artifact).optional(),
    /** 工具结果附带的内容寻址图片附件（如 `read_file` 读图）。 */
    attachments: z.array(imageAttachmentSchema).max(5).optional(),
  })
  .strict();
const block = z
  .object({
    id: text,
    kind: z.enum(['text', 'thinking', 'tool', 'image']),
    text,
    state: z.enum(['streaming', 'completed', 'interrupted']),
    revision: z.number(),
    tool: tool.optional(),
    image: imageAttachmentSchema.optional(),
    /** 技能信封文本块的来源技能名；页面据此折叠为徽章，正文不再整段展开。 */
    skillName: text.optional(),
  })
  .strict();
/** 单条助手消息的模型消耗；只用于展示，旧记录缺失时整块省略。 */
const usage = z
  .object({
    promptTokens: z.number().nonnegative(),
    completionTokens: z.number().nonnegative(),
    totalTokens: z.number().nonnegative(),
  })
  .strict();
const turnMeta = z
  .object({
    agentName: text.optional(),
    modelLabel: text.optional(),
    effortLabel: text.optional(),
    modeLabel: text.optional(),
  })
  .strict();
const handoffPayload = z
  .object({
    fromTitle: z.string().max(200),
    context: z.string().min(1).max(64_000),
  })
  .strict();
const questionOptionSchema = z
  .object({
    label: z.string().min(1).max(256),
    description: z.string().max(1024).optional(),
  })
  .strict();
const questionItemSchema = z
  .object({
    id,
    header: z.string().max(128).optional(),
    question: z.string().min(1).max(2048),
    multiSelect: z.boolean().optional(),
    options: z.array(questionOptionSchema).min(2).max(5),
  })
  .strict();
const questionAnswerSchema = z
  .object({
    selectedLabels: z.array(z.string().min(1).max(256)).max(16),
    customText: z.string().max(4096).optional(),
  })
  .strict();
const questionResolutionSchema = z
  .object({
    status: z.enum(['answered', 'skipped', 'unavailable']),
    answers: z.record(z.string(), questionAnswerSchema),
  })
  .strict();
const message = z
  .object({
    id: text,
    role: z.enum(['user', 'assistant', 'system', 'tool']),
    state: z.enum(['streaming', 'completed', 'interrupted']),
    persisted: z.boolean(),
    blocks: z.array(block),
    usage: usage.optional(),
    turnMeta: turnMeta.optional(),
  })
  .strict();
const identity = z
  .object({
    conversationId: id,
    branchId: id,
    viewEpoch: z.number().int().nonnegative(),
  })
  .strict();
const result = z.enum(['completed', 'failed', 'aborted']);
const notice = z.object({ id: text, level: z.enum(['info', 'warning', 'error']), text }).strict();
/** 任务清单只读投影；四态包含 cancelled，宿主按历史重算后整体下发。 */
const todoItem = z
  .object({
    id: text,
    title: text,
    status: z.enum(['pending', 'in_progress', 'completed', 'cancelled']),
  })
  .strict();
const todos = z
  .object({
    items: z.array(todoItem),
    updatedAt: z.number().optional(),
    revision: z.number().int().nonnegative(),
  })
  .strict();
const retryStatus = z
  .object({
    step: z.number().int().nonnegative(),
    attempt: z.number().int().positive(),
    maxRetries: z.number().int().nonnegative(),
    delayMs: z.number().nonnegative(),
    nextRetryAt: z.number().nonnegative(),
    category: text,
    message: text,
  })
  .strict();
const diffSummary = z
  .object({
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  })
  .strict();
/** 受管 Git Worktree 只读摘要；工作树列表查询额外附带当前空间内的会话占用与可清理提示。 */
export const WorktreeSummarySchema = z
  .object({
    id,
    projectRoot: text,
    worktreePath: text,
    branch: text,
    baseRef: text,
    baseCommit: id,
    createdAt: z.number().int().nonnegative(),
    inUse: z.boolean().optional(),
    prunable: z.boolean().optional(),
    missing: z.boolean().optional(),
  })
  .strict();
/** 受管 Git Worktree 只读摘要 DTO。 */
export type WorktreeSummary = z.infer<typeof WorktreeSummarySchema>;
const worktreeSummary = WorktreeSummarySchema;
const worktreeCreateOption = z
  .object({
    enabled: z.boolean().optional(),
    branch: z.string().min(1).max(256).optional(),
    baseRef: z.string().min(1).max(256).optional(),
  })
  .strict();
const checkpointItem = z
  .object({
    ordinal: z.number().int().nonnegative(),
    createdAt: z.number().int().nonnegative(),
    startTree: id,
    endTree: id,
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    changedFilesCount: z.number().int().nonnegative(),
    label: text.optional(),
  })
  .strict();
const fileDiffItem = z
  .object({
    path: text,
    status: z.enum(['added', 'modified', 'deleted', 'renamed']),
    originalPath: text.optional(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    binary: z.boolean(),
    patch: text,
    truncated: z.boolean(),
  })
  .strict();
const worktreeChangedFile = z
  .object({
    path: text,
    status: z.enum(['added', 'modified', 'deleted', 'renamed']),
    oldPath: text.optional(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    binary: z.boolean(),
  })
  .strict();
const worktreeStatus = z
  .object({
    id,
    projectRoot: text,
    worktreePath: text,
    branch: text,
    baseRef: text,
    baseCommit: id,
    headCommit: id.optional(),
    exists: z.boolean(),
    linkVerified: z.boolean(),
    dirty: z.boolean(),
    untrackedCount: z.number().int().nonnegative(),
    aheadCount: z.number().int().nonnegative(),
    behindCount: z.number().int().nonnegative(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    changedFiles: z.array(worktreeChangedFile).max(10_000),
  })
  .strict();
const mergePreview = z
  .object({
    worktreeId: id,
    branch: text,
    baseRef: text,
    aheadCount: z.number().int().nonnegative(),
    behindCount: z.number().int().nonnegative(),
    worktreeDirty: z.boolean(),
    mainDirty: z.boolean(),
    canApply: z.boolean().optional(),
    blockingReason: text.optional(),
    additions: z.number().int().nonnegative().optional(),
    deletions: z.number().int().nonnegative().optional(),
    previewToken: id,
    changedFiles: z
      .array(
        z
          .object({
            path: text,
            status: text,
            additions: z.number().int().nonnegative(),
            deletions: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(10_000),
  })
  .strict();
/** 完整展示白名单校验，拒绝传入 Core 私有块与任意扩展字段。 */
export const PresentationStateSchema = z
  .object({
    identity,
    sequence: z.number().int().nonnegative(),
    messages: z.array(message),
    pendingMessages: z.array(message),
    order: z.array(text),
    operation: z
      .object({
        id,
        phase: z.enum(['idle', 'running', 'cancelling', 'settling']),
        result: result.optional(),
      })
      .strict()
      .optional(),
    expanded: z.record(text, z.boolean()),
    notices: z.array(notice),
    /** 无成功 `todo_write` 历史时缺省；桌面 pill 与浮层据此隐藏。 */
    todos: todos.optional(),
    /** 模型请求处于自动退避重试等待窗口时下发；收到新流式增量或终态后自动清除。 */
    retryStatus: retryStatus.optional(),
    /** 会话绑定的受管 Git Worktree 只读摘要（运行在主工作区时缺省）。 */
    worktree: worktreeSummary.optional(),
    /** 当前会话检查点累计增删行数摘要。 */
    diffSummary: diffSummary.optional(),
  })
  .strict();
const change = z.discriminatedUnion('type', [
  z.object({ type: z.literal('operation_started') }).strict(),
  z.object({ type: z.literal('cancellation_requested') }).strict(),
  z.object({ type: z.literal('operation_result'), result }).strict(),
  z.object({ type: z.literal('operation_settled'), result: result.optional() }).strict(),
  z
    .object({
      type: z.literal('append'),
      messageId: text,
      blockId: text,
      kind: z.enum(['text', 'thinking']),
      text,
    })
    .strict(),
  z.object({ type: z.literal('block_stopped'), blockId: text }).strict(),
  z.object({ type: z.literal('tool_changed'), messageId: text, block }).strict(),
  z
    .object({
      type: z.literal('message_committed'),
      message,
      provisionalId: text.optional(),
      aliases: z.record(text, text).optional(),
    })
    .strict(),
  // 重试截断历史后整体替换消息列表；页面必须丢弃旧回答，不能当增量追加；带 branchId 时同步活动分支。
  z
    .object({
      type: z.literal('history_replaced'),
      messages: z.array(message),
      branchId: id.optional(),
    })
    .strict(),
  z.object({ type: z.literal('stream_reset'), messageId: text }).strict(),
  z
    .object({
      type: z.literal('retry_status_changed'),
      retryStatus: retryStatus.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('set_expanded'),
      blockId: text,
      expanded: z.boolean(),
    })
    .strict(),
  z.object({ type: z.literal('todos_changed'), todos: todos.optional() }).strict(),
  z
    .object({ type: z.literal('diff_summary_changed'), diffSummary: diffSummary.optional() })
    .strict(),
  notice.extend({ type: z.literal('diagnostic') }),
]);
/** 顺序增量只承载展示字段，序号不作为授权凭证。 */
export const PresentationEventSchema = identity.extend({
  sequence: z.number().int().positive(),
  operationId: id.optional(),
  change,
});
const runReceipt = z
  .object({
    workspaceId: id,
    sessionId: id,
    runId: id,
    operationId: id,
    phase: z.enum(['running', 'cancelling', 'settling', 'idle']),
    startedAt: z.number().optional(),
    settledAt: z.number().optional(),
    result: result.optional(),
    error: error.optional(),
    collaborationRunId: id.optional(),
  })
  .strict();
const subagentOrigin = z
  .object({
    agentId: id,
    role: id,
    description: text,
    childSessionId: id.optional(),
    parentSessionId: id,
  })
  .strict();
const permissionRuleScopeSchema = z.enum(['session', 'project', 'global']);
const permissionRuleEffectSchema = z.enum(['allow', 'deny']);
const permissionRiskClassSchema = z.enum([
  'read',
  'workspace-write',
  'vcs-write',
  'network',
  'destructive',
  'escape',
  'unknown',
]);
const suggestedPermissionRuleSchema = z
  .object({
    action: id,
    resource: z.string().min(1).max(512),
    maxClass: permissionRiskClassSchema,
  })
  .strict();
const approvalImpactSchema = z
  .object({
    writes: z.array(z.string().max(1024)).max(64),
    network: z.boolean(),
  })
  .strict();
const approvalBatchItemSchema = z
  .object({
    id,
    toolName: id,
    summary: z.string().max(1_024),
    impact: approvalImpactSchema,
  })
  .strict();
const permissionRuleSchema = z
  .object({
    id,
    scope: permissionRuleScopeSchema,
    action: id,
    resource: z.string().min(1).max(512),
    effect: permissionRuleEffectSchema,
    maxClass: permissionRiskClassSchema,
    createdAt: z.number().int().nonnegative().optional(),
    note: z.string().max(512).optional(),
  })
  .strict();
const permissionRuleInputSchema = z
  .object({
    id: id.optional(),
    action: id,
    resource: z.string().min(1).max(512),
    effect: permissionRuleEffectSchema,
    maxClass: permissionRiskClassSchema,
    note: z.string().max(512).optional(),
  })
  .strict();
const permissionProjectStatusSchema = z
  .object({
    exists: z.boolean(),
    trusted: z.boolean(),
    approved: z.boolean(),
    currentSha256: z.string().max(128).optional(),
    approvedSha256: z.string().max(128).optional(),
    strippedHighRiskCount: z.number().int().nonnegative(),
    rules: z.array(permissionRuleSchema),
  })
  .strict();
const permissionRulesSnapshotSchema = z
  .object({
    globalRules: z.array(permissionRuleSchema),
    projectRules: z.array(permissionRuleSchema),
    sessionRules: z.array(permissionRuleSchema),
    projectStatus: permissionProjectStatusSchema,
  })
  .strict();
const hookEventSchema = z.enum(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']);
const hookScopeSchema = z.enum(['global', 'project']);
const hookEntrySchema = z
  .object({
    id,
    scope: hookScopeSchema,
    event: hookEventSchema,
    command: text,
    matcher: text.optional(),
    timeoutMs: z.number().int().positive(),
    enabled: z.boolean(),
    active: z.boolean(),
    description: text.optional(),
  })
  .strict();
const hooksProjectStatusSchema = z
  .object({
    exists: z.boolean(),
    trusted: z.boolean(),
    approved: z.boolean(),
    pendingApproval: z.boolean(),
    currentSha256: z.string().max(128).optional(),
    approvedSha256: z.string().max(128).optional(),
    invalidCount: z.number().int().nonnegative(),
    hooks: z.array(hookEntrySchema),
  })
  .strict();
const hooksSnapshotSchema = z
  .object({
    globalHooks: z.array(hookEntrySchema),
    projectHooks: z.array(hookEntrySchema),
    projectStatus: hooksProjectStatusSchema,
  })
  .strict();
const approval = session.extend({
  workspaceName: text,
  workspaceRoot: text,
  conversationId: id,
  approvalId: id,
  runId: id,
  toolName: text,
  capabilities: z.array(text),
  description: text,
  sessionAllowed: z.boolean(),
  projectRuleAllowed: z.boolean().optional(),
  riskClass: permissionRiskClassSchema.optional(),
  suggestedRule: suggestedPermissionRuleSchema.optional(),
  impact: approvalImpactSchema.optional(),
  batchItems: z.array(approvalBatchItemSchema).max(32).optional(),
  expiresAt: z.number(),
  subagentOrigin: subagentOrigin.optional(),
});
const opened = session.extend({
  conversationId: id,
  configuration: z.object({ profileId: id, role, mode }).strict(),
  worktree: worktreeSummary.optional(),
});
const sessionDelegation = z
  .object({
    parentSessionId: id,
    parentTitle: text.optional(),
    taskName: text,
  })
  .strict();
const history = z
  .object({
    conversationId: id,
    title: text,
    messageCount: z.number(),
    lastActivityAt: z.number(),
    /** 置顶只影响列表次序；Host 已按置顶优先排好，页面不再二次重排。 */
    pinned: z.boolean().optional(),
    unavailableReason: text.optional(),
    /** 保留型委派子会话的父级归属摘要；普通根会话缺省。 */
    delegation: sessionDelegation.optional(),
  })
  .strict();
/** 活跃历史与归档历史共用同一页结构；归档页只换数据来源，不另立字段。 */
const historyList = z
  .object({
    items: z.array(history).max(100),
    page: z.number().int(),
    pages: z.number().int(),
    total: z.number().int(),
  })
  .strict();
/** 归档/删除只按会话身份定位，不接受页面自带的文件路径或桶键。 */
const conversation = z.object({ workspaceId: id, conversationId: id }).strict();

/** 会话看板：缺失事实用 null 显式表达，渲染层据此显示「未记录」而不是 0。 */
const evidenceChange = z
  .object({
    path: text,
    callId: text,
    status: z.enum(['recorded', 'truncated', 'missing']),
    additions: z.number().int().nonnegative().nullable(),
    deletions: z.number().int().nonnegative().nullable(),
  })
  .strict();
const evidenceReference = z
  .object({
    sessionId: text,
    recordId: text,
    role: z.enum(['user', 'assistant', 'branch_summary']),
    timestamp: z.number().int().nonnegative(),
    title: text.nullable(),
  })
  .strict();
const evidenceMcp = z
  .object({
    server: text,
    calls: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  })
  .strict();
const evidenceDelegation = z
  .object({
    sessionId: text,
    title: text,
    taskName: text,
    state: z.enum(['running', 'ended', 'finished', 'idle', 'archived']),
    summary: text.nullable(),
    lastActivityAt: z.number().int().nonnegative(),
  })
  .strict();
const evidence = z
  .object({
    summary: z
      .object({
        additions: z.number().int().nonnegative(),
        deletions: z.number().int().nonnegative(),
        truncatedFiles: z.number().int().nonnegative(),
        missingFiles: z.number().int().nonnegative(),
        references: z.number().int().nonnegative(),
        mcpCalls: z.number().int().nonnegative(),
        mcpFailures: z.number().int().nonnegative(),
        runningDelegations: z.number().int().nonnegative(),
      })
      .strict(),
    changes: z.array(evidenceChange).max(100_000),
    references: z.array(evidenceReference).max(100_000),
    mcp: z.array(evidenceMcp).max(100_000),
    delegations: z.array(evidenceDelegation).max(100_000),
  })
  .strict();

/** 资源物理来源归属摘要（020 §3.1.2）。 */
const resourceProvenance = z
  .object({
    scope: z.enum(['project', 'global', 'builtin']),
    origin: z.enum(['kapibala', 'agents', 'plugin', 'builtin']),
    resourceId: text.optional(),
    sourcePath: text.optional(),
  })
  .strict();

/** 面板诊断条目；message 已过脱敏管道，不得携带密钥原文。 */
const mcpDiagnostic = z
  .object({
    severity: z.enum(['error', 'warning', 'info']),
    code: text,
    serverName: text.optional(),
    message: text,
  })
  .strict();
/** 批准状态只含结论与时间戳，绝不携带配置值或密钥。 */
const mcpApproval = z
  .object({
    approved: z.boolean(),
    /** 最近一次批准时间；配置变化后仍保留，用于提示「批准已过期」。 */
    approvedAt: text.optional(),
  })
  .strict();
const mcpServer = z
  .object({
    name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    source: z.enum(['global', 'project']),
    type: z.enum(['stdio', 'http', 'disabled']),
    /** 目标摘要（命令行或 URL），已脱敏；env/headers 只报存在性不报值。 */
    target: text,
    /**
     * 编辑回填面：未脱敏的原始 command/args/url。目标串内嵌密钥（触发脱敏）时缺省，
     * 页面须转 keepTransport 编辑——禁止拿脱敏摘要回写传输字段。
     */
    edit: z
      .object({
        command: text.optional(),
        args: z.array(text).max(64).optional(),
        url: text.optional(),
      })
      .strict()
      .optional(),
    hasSecretSurface: z.boolean(),
    enabled: z.boolean(),
    required: z.boolean(),
    /**
     * 逐服务器启动批准状态；只对进入批准条目表的 server 下发。
     * 未信任项目的声明不启动，因此不提供批准态，页面据此显示为不可操作。
     */
    approval: mcpApproval.optional(),
    /** 资源来源层与插件归属。 */
    provenance: resourceProvenance.optional(),
    /** 非 `.kapibala/mcp.json` 来源（如 `.agents` 或插件贡献）在面板内为只读。 */
    readOnly: z.boolean().optional(),
    diagnostics: z.array(mcpDiagnostic).max(64),
  })
  .strict();
const mcpSnapshot = z
  .object({
    projectTrusted: z.boolean(),
    servers: z.array(mcpServer).max(200),
    diagnostics: z.array(mcpDiagnostic).max(200),
  })
  .strict();
/** 外部 Harness 名单与宿主导入服务一致；新增来源必须两侧同步。 */
const mcpImportHarness = z.enum(['claude-desktop', 'claude-code', 'cursor']);
/**
 * 导入候选的安全投影：宿主原对象还带完整 `config`（含 env / headers 值）与摘要，
 * 这些字段留在宿主进程，绝不进入 renderer。
 */
const mcpImportCandidate = z
  .object({
    harness: mcpImportHarness,
    name: z.string().min(1).max(256),
    /** 来源文件绝对路径；执行导入时按它做 TOCTOU 比对。 */
    sourceRef: text,
    origin: z.enum(['global', 'project']),
    transport: z.enum(['stdio', 'http']),
    /** 目标摘要（命令行或端点 URL），已脱敏。 */
    target: text,
    hasSecretSurface: z.boolean(),
    strippedFields: z.array(text).max(64),
    /** 名称不合法时的原因；非空表示导入必然失败。 */
    nameProblem: text.optional(),
    conflict: z.enum(['none', 'exists-enabled', 'exists-disabled']),
    previouslyImported: z
      .object({
        installedAt: text,
        installedDigest: text,
        sourceUnchanged: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();
const mcpImportScan = z
  .object({
    sources: z
      .array(
        z
          .object({
            harness: mcpImportHarness,
            label: text,
            files: z
              .array(
                z
                  .object({
                    path: text,
                    origin: z.enum(['global', 'project']),
                    readable: z.boolean(),
                    servers: z.number().int().nonnegative(),
                  })
                  .strict(),
              )
              .max(8),
            candidates: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(8),
    candidates: z.array(mcpImportCandidate).max(400),
    diagnostics: z.array(mcpDiagnostic).max(4000),
  })
  .strict();
const mcpImportOutcome = z
  .object({
    harness: text,
    name: text,
    status: z.enum(['imported', 'unchanged', 'skipped-conflict', 'failed']),
    sourceRef: text.optional(),
    targetPath: text.optional(),
    message: text.optional(),
    strippedFields: z.array(text).max(64).optional(),
  })
  .strict();
const mcpImportResult = z
  .object({
    scope: z.enum(['global', 'project']),
    items: z.array(mcpImportOutcome).max(400),
    imported: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    skippedConflict: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    diagnostics: z.array(mcpDiagnostic).max(4000),
  })
  .strict();
const skillSummary = z
  .object({
    name: z.string().min(1).max(128),
    scope: z.enum(['global', 'project', 'builtin']),
    available: z.boolean(),
    unavailableReason: text.optional(),
    userInvocable: z.boolean(),
    disabled: z.boolean(),
    description: text,
    sourceRoot: text,
    filePath: text,
    provenance: resourceProvenance.optional(),
    remote: z
      .object({
        source: text,
        installedAt: text,
        archiveDigest: text,
        ref: text.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const skillsSnapshot = z
  .object({
    enabled: z.boolean(),
    skills: z.array(skillSummary).max(5000),
    diagnostics: z
      .array(
        z
          .object({
            code: text,
            level: z.enum(['warn', 'error']),
            path: text,
            message: text,
          })
          .strict(),
      )
      .max(2000),
  })
  .strict();
const skillDiagnostic = z
  .object({ code: text, level: z.enum(['warn', 'error']), path: text, message: text })
  .strict();
/** 外部 Harness 名单与宿主导入服务一致；新增来源必须两侧同步。 */
const skillHarness = z.enum(['claude-code', 'codex', 'cursor', 'opencode']);
const pluginDiagnostic = z
  .object({
    severity: z.enum(['info', 'warn', 'error']),
    code: text,
    pluginId: text.optional(),
    message: text,
    pathDigest: text.optional(),
  })
  .strict();
const pluginSummary = z
  .object({
    id: text,
    name: text,
    version: text.optional(),
    description: text.optional(),
    author: text.optional(),
    provenance: resourceProvenance,
    digest: text,
    enabled: z.boolean(),
    trusted: z.boolean(),
    approved: z.boolean(),
    active: z.boolean(),
    skillCount: z.number().int().nonnegative(),
    agentCount: z.number().int().nonnegative(),
    mcpCount: z.number().int().nonnegative(),
    strippedExecutableFields: z.array(text).max(64),
    diagnostics: z.array(pluginDiagnostic).max(100),
  })
  .strict();
const pluginsSnapshot = z
  .object({
    projectTrusted: z.boolean(),
    summaries: z.array(pluginSummary).max(200),
    diagnostics: z.array(pluginDiagnostic).max(500),
  })
  .strict();
const agentDiagnostic = z
  .object({
    code: text,
    level: z.enum(['warn', 'error']),
    message: text,
  })
  .strict();
const customAgent = z
  .object({
    name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    description: text,
    mode: z.enum(['subagent', 'primary', 'all']),
    role: text,
    model: text.optional(),
    effort: text.optional(),
    tools: z.array(text).max(128).optional(),
    disallowedTools: z.array(text).max(128).optional(),
    skills: z.array(text).max(128).optional(),
    scope: z.enum(['project', 'global']),
    origin: z.enum(['kapibala', 'agents', 'plugin']),
    available: z.boolean(),
    unavailableReason: text.optional(),
    diagnostics: z.array(agentDiagnostic).max(100),
  })
  .strict();
const agentsSnapshot = z
  .object({
    projectTrusted: z.boolean(),
    agents: z.array(customAgent).max(500),
    diagnostics: z.array(agentDiagnostic).max(500),
  })
  .strict();
const agentInspect = z
  .object({
    agent: customAgent,
    instructionsPreview: text.optional(),
  })
  .strict();
const agentImportCandidate = z
  .object({
    harness: z.enum(['claude-code', 'codex', 'opencode']),
    name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    description: text,
    mode: text,
    origin: z.enum(['global', 'project']),
    files: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    strippedFields: z.array(text).max(64),
    conflict: z.enum(['none', 'exists']),
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
    unpublished: text.optional(),
  })
  .strict();
const agentImportScan = z
  .object({
    scope: z.enum(['global', 'project']),
    candidates: z.array(agentImportCandidate).max(256),
    diagnostics: z.array(agentDiagnostic).max(500),
    partial: z.boolean(),
  })
  .strict();
const agentImportResult = z
  .object({
    scope: z.enum(['global', 'project']),
    items: z
      .array(
        z
          .object({
            harness: text,
            name: text,
            status: text,
            message: text.optional(),
            strippedFields: z.array(text).max(64).optional(),
          })
          .strict(),
      )
      .max(256),
    imported: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    skippedConflict: z.number().int().nonnegative(),
    skippedLimit: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  })
  .strict();
/** 记忆目录内单个文件水位；只回传相对文件名与统计，绝不暴露用户主目录绝对路径。 */
const memoryFile = z
  .object({
    path: text,
    bytes: z.number().int().nonnegative(),
    lines: z.number().int().nonnegative(),
  })
  .strict();
/** `MEMORY.md` 读取快照；`content` 已按 200 行 / 25 KB 注入预算截断，超限由 `truncated` 标记。 */
const memoryState = z
  .object({
    path: text,
    content: text,
    bytes: z.number().int().nonnegative(),
    lines: z.number().int().nonnegative(),
    truncated: z.boolean(),
    exists: z.boolean(),
    maxLines: z.number().int().positive(),
    maxBytes: z.number().int().positive(),
    files: z.array(memoryFile).max(5000),
  })
  .strict();
/** 写入/删除结果；删除成功时 bytes/lines 归零，页面据此刷新水位与列表。 */
const memoryWriteResult = z
  .object({
    path: text,
    bytes: z.number().int().nonnegative(),
    lines: z.number().int().nonnegative(),
    deleted: z.boolean(),
  })
  .strict();
/** 单个主题笔记正文快照；宿主已按 64 KiB 读取上限裁剪，页面只做编辑展示。 */
const memoryFileContent = z
  .object({
    path: text,
    content: text,
    bytes: z.number().int().nonnegative(),
    lines: z.number().int().nonnegative(),
    truncated: z.boolean(),
  })
  .strict();
/** 洞察热力单日格；无活动的日期由宿主补齐为 0，页面无需自行补洞。 */
const insightsDay = z
  .object({
    date: text,
    tokens: z.number().int().nonnegative(),
    costMicrosByCurrency: z.record(z.string(), z.number().int().nonnegative()),
    sessions: z.number().int().nonnegative(),
  })
  .strict();
/** 7/30 天洞察快照；费用按币种分账，`cacheHitRate` 与 `successRate` 均为 0..1 比例。 */
const insightsSnapshot = z
  .object({
    days: z.number().int().min(1).max(90),
    from: text,
    to: text,
    heatmap: z.array(insightsDay).max(90),
    totals: z
      .object({
        tokens: z.number().int().nonnegative(),
        promptTokens: z.number().int().nonnegative(),
        completionTokens: z.number().int().nonnegative(),
        sessions: z.number().int().nonnegative(),
        subagents: z.number().int().nonnegative(),
      })
      .strict(),
    cacheHitRate: z.number().min(0).max(1),
    costMicrosByCurrency: z.record(z.string(), z.number().int().nonnegative()),
    models: z
      .array(
        z
          .object({
            modelId: text,
            tokens: z.number().int().nonnegative(),
            calls: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(2000),
    tools: z
      .array(
        z
          .object({
            name: text,
            calls: z.number().int().nonnegative(),
            successes: z.number().int().nonnegative(),
            successRate: z.number().min(0).max(1),
          })
          .strict(),
      )
      .max(5000),
    rebuiltAt: z.number().int().nonnegative(),
  })
  .strict();
const skillImportCandidate = z
  .object({
    harness: skillHarness,
    name: z.string().min(1).max(128),
    directoryName: z.string().min(1).max(256),
    description: text,
    sourceRef: text,
    origin: z.enum(['global', 'project']),
    files: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    hasScripts: z.boolean(),
    strippedFields: z.array(text).max(64),
    conflict: z.enum(['none', 'exists-enabled', 'exists-disabled']),
    unpublished: text.optional(),
    previouslyImported: z
      .object({
        installedAt: text,
        installedDigest: text,
        sourceUnchanged: z.boolean(),
        changedFiles: z.array(text).max(4096),
      })
      .strict()
      .optional(),
  })
  .strict();
const skillImportScan = z
  .object({
    sources: z
      .array(
        z
          .object({
            harness: skillHarness,
            label: text,
            roots: z
              .array(
                z
                  .object({
                    path: text,
                    scope: z.enum(['global', 'project']),
                    readable: z.boolean(),
                  })
                  .strict(),
              )
              .max(8),
            candidates: z.number().int().nonnegative(),
            partial: z.boolean(),
            truncated: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(8),
    candidates: z.array(skillImportCandidate).max(4000),
    diagnostics: z.array(skillDiagnostic).max(4000),
    partial: z.boolean(),
  })
  .strict();
const skillImportOutcome = z
  .object({
    harness: text,
    name: text,
    status: z.enum(['imported', 'unchanged', 'skipped-conflict', 'skipped-limit', 'failed']),
    sourceRef: text.optional(),
    targetPath: text.optional(),
    message: text.optional(),
    strippedFields: z.array(text).max(64).optional(),
  })
  .strict();
const skillImportResult = z
  .object({
    scope: z.enum(['global', 'project']),
    items: z.array(skillImportOutcome).max(1000),
    imported: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    skippedConflict: z.number().int().nonnegative(),
    skippedLimit: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    truncated: z.number().int().nonnegative(),
    diagnostics: z.array(skillDiagnostic).max(4000),
  })
  .strict();
/** 远程安装/更新结果：`unchanged` 表示归档摘要与已装版本一致。 */
const remoteSkillInstallResult = z
  .object({
    status: z.enum(['installed', 'unchanged', 'skipped-conflict']),
    skillName: text,
    fileCount: z.number().int().nonnegative(),
    message: text.optional(),
  })
  .strict();
const remoteSkillUninstallResult = z.object({ removed: z.boolean() }).strict();
/** 批量远程更新结果：只统计成功/未变化/跳过与失败技能名，不回传归档正文。 */
const remoteSkillUpdateResult = z
  .object({
    updated: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    failures: z.array(text).max(50),
  })
  .strict();

/**
 * 更新检查结果：只携带判断结论与资产地址，不含下载内容。
 * `unknown` 表示网络或响应异常，页面静默降级，不阻断使用。
 */
const updateCheckResult = z
  .object({
    status: z.enum(['update-available', 'up-to-date', 'no-asset', 'unknown']),
    currentVersion: text,
    latestVersion: text.optional(),
    releaseUrl: z.url().max(2048).optional(),
    /** 当前平台安装包；仅在 `update-available` 时存在。 */
    installer: z
      .object({ name: text, url: z.url().max(2048), size: z.number().nonnegative() })
      .strict()
      .optional(),
    /** 同一平台的 SHA256 清单；下载与打开前必须校验。 */
    checksum: z
      .object({ name: text, url: z.url().max(2048) })
      .strict()
      .optional(),
    reason: text.optional(),
  })
  .strict();

/**
 * 下载结果：下载完成只代表文件已通过 SHA256 校验，`opened` 表示系统是否成功
 * 唤起安装包；失败只返回稳定原因码与可选细节，页面负责转成中文提示。
 */
const updateDownloadResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('downloaded'), filePath: text, opened: z.boolean() }).strict(),
  z.object({ status: z.literal('cancelled') }).strict(),
  z.object({ status: z.literal('failed'), reason: text, detail: text.optional() }).strict(),
]);

const externalTransport = z.enum(['acp', 'claude-cli', 'codex-app-server', 'pi-rpc']);
const externalSessionStatus = z.enum([
  'starting',
  'idle',
  'running',
  'waiting_approval',
  'cancelling',
  'ended',
  'failed',
]);
const externalConfigCategory = z.enum(['model', 'mode', 'thought_level']);
const externalConfigChoice = z
  .object({
    value: z.string().min(1).max(256),
    name: text,
    description: text.optional(),
    group: text.optional(),
    supportedThoughtLevels: z.array(z.string().min(1).max(64)).max(32).optional(),
    defaultThoughtLevel: z.string().min(1).max(64).optional(),
  })
  .strict();
const externalConfigOption = z
  .object({
    id: z.string().min(1).max(128),
    name: text,
    category: externalConfigCategory,
    currentValue: z.string().min(1).max(256).optional(),
    options: z.array(externalConfigChoice).max(200),
  })
  .strict();
const externalProbe = z
  .object({
    available: z.boolean(),
    status: z.enum([
      'ready',
      'auth_unverified',
      'needs_login',
      'not_installed',
      'invalid_shim',
      'handshake_failed',
    ]),
    agentName: text.optional(),
    version: text.optional(),
    loadSupported: z.boolean(),
    reason: text.optional(),
    loginHint: text.optional(),
    installHint: text.optional(),
    configOptions: z.array(externalConfigOption).max(16).optional(),
  })
  .strict();
const externalHarness = z
  .object({
    id,
    name: text,
    transport: externalTransport,
    command: text,
    args: z.array(text).max(128),
    envFrom: z.array(id).max(64),
    builtin: z.boolean(),
    registryId: id.optional(),
    hasOverride: z.boolean(),
    enabled: z.boolean(),
    /** 是否允许被 `delegate_external` 程序化派发；内置 antigravity 固定 false。 */
    allowProgrammaticDispatch: z.boolean().optional(),
    /** 是否已通过无工具受限隔离门禁，可作为自动审查者；未验证驱动一律 false。 */
    restrictedReview: z.boolean().optional(),
    restrictedReviewReason: text.optional(),
    quotaSupported: z.boolean().optional(),
    probe: externalProbe.optional(),
    cachedConfigOptions: z.array(externalConfigOption).max(16).optional(),
    cachedConfigUpdatedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
const quotaWindow = z
  .object({
    id,
    period: z.enum(['five-hour', 'weekly', 'monthly', 'other']),
    label: z.string().max(128).optional(),
    state: z.enum(['available', 'disabled']),
    remainingPercent: z.number().min(0).max(100).optional(),
    resetsAt: z.number().int().nonnegative().max(8_640_000_000_000_000).optional(),
  })
  .strict();
const quotaGroup = z
  .object({
    id,
    label: z.string().max(128),
    scope: z.enum(['account', 'model-group', 'model']),
    modelPrefixes: z.array(id).max(64).optional(),
    windows: z.array(quotaWindow).max(16),
  })
  .strict();
const externalQuotaResult = z.union([
  z
    .object({
      status: z.literal('ok'),
      snapshot: z
        .object({
          observedAt: z.number().int().nonnegative().max(8_640_000_000_000_000),
          refreshable: z.boolean(),
          groups: z.array(quotaGroup).min(1).max(32),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      status: z.enum(['unsupported', 'login_required', 'unavailable', 'failed']),
    })
    .strict(),
]);
/** 浏览器可消费的额度快照或安全失败状态，由桌面 IPC 校验后交给输入框。 */
export type DesktopQuotaResult = z.infer<typeof externalQuotaResult>;
/** 单组可见额度；同组模型共用各窗口，缺省百分比表示未上报。 */
export type DesktopQuotaGroup = z.infer<typeof quotaGroup>;
const externalTemplate = z
  .object({
    registryId: id,
    name: text,
    description: text,
    command: text,
    args: z.array(text).max(128),
    envFrom: z.array(id).max(64).optional(),
    installHint: text,
    loginHint: text.optional(),
    website: text.optional(),
  })
  .strict();
const externalSession = z
  .object({
    id,
    harnessId: id,
    harnessName: text,
    transport: externalTransport,
    workspaceRoot: text,
    title: text,
    customTitle: z.boolean().optional(),
    status: externalSessionStatus,
    resumable: z.boolean(),
    canContinue: z.boolean(),
    hasArchive: z.boolean(),
    pendingApprovalCount: z.number().int().nonnegative(),
    modelLabel: text.optional(),
    modeLabel: text.optional(),
    thoughtLevelLabel: text.optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    lastError: text.optional(),
    worktree: worktreeSummary.optional(),
    diffSummary: diffSummary.optional(),
    collaborationRunId: id.optional(),
  })
  .strict();
const externalApproval = z
  .object({
    approvalId: id,
    sessionId: id,
    toolCallId: id,
    toolTitle: text,
    target: text.optional(),
    warning: text.optional(),
    options: z
      .array(z.object({ optionId: id, label: text, kind: text }).strict())
      .min(1)
      .max(32),
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
const externalSnapshot = z
  .object({
    session: externalSession,
    sequence: z.number().int().nonnegative(),
    truncatedArchive: z.boolean().optional(),
    messages: z.array(message),
    operation: z
      .object({
        id,
        phase: z.enum(['idle', 'running', 'cancelling', 'settling']),
        result: result.optional(),
      })
      .strict()
      .optional(),
    approvals: z.array(externalApproval),
    plan: todos.optional(),
    notices: z.array(notice),
    configOptions: z.array(externalConfigOption).max(16).optional(),
    worktree: worktreeSummary.optional(),
    diffSummary: diffSummary.optional(),
    collaborationRunId: id.optional(),
  })
  .strict();

const terminalShellOption = z
  .object({
    id,
    label: text,
  })
  .strict();

const terminalInstance = z
  .object({
    id,
    title: text,
    cwdLabel: text,
    shell: text,
    status: z.enum(['starting', 'running', 'exited', 'unavailable']),
    exitCode: z.number().int().nullable().optional(),
    replayBuffer: text,
    unavailableReason: text.optional(),
  })
  .strict();

const terminalSessionSnapshot = z
  .object({
    terminals: z.array(terminalInstance).max(8),
    activeTerminalId: id.optional(),
    shells: z.array(terminalShellOption).max(32),
    unavailableReason: text.optional(),
  })
  .strict();

const localePreference = z.enum(['system', 'zh-CN', 'en']);
const resolvedLocale = z.enum(['zh-CN', 'en']);
const preferredShell = z.enum([
  'auto',
  'pwsh',
  'powershell',
  'cmd',
  'git-bash',
  'zsh',
  'bash',
  'fish',
  'sh',
]);
const typographyPreferences = z
  .object({
    uiFontFamily: z.string().min(1).max(120),
    codeFontFamily: z.string().min(1).max(120),
    chatFontSize: z.number().int().min(13).max(18),
    terminalFontSize: z.number().int().min(11).max(18),
    codeLigatures: z.boolean(),
  })
  .strict();
const generalPreferences = z
  .object({
    timeFormat: z.enum(['system', 'relative', '24h', '12h']),
    sendShortcut: z.enum(['enter', 'mod-enter']),
    codeWordWrap: z.boolean(),
    desktopNotifications: z.boolean(),
    preferredShell,
    workspaceSort: workspaceSortSchema.optional(),
  })
  .strict();
const confirmationPreferences = z
  .object({
    deleteSession: z.boolean(),
    archiveSession: z.boolean(),
    closeActiveTerminal: z.boolean(),
  })
  .strict();
const preferencesPatch = z
  .object({
    theme: theme.optional(),
    locale: localePreference.optional(),
    typography: typographyPreferences.partial().optional(),
    general: generalPreferences.partial().optional(),
    confirmations: confirmationPreferences.partial().optional(),
    resetGeneral: z.boolean().optional(),
  })
  .strict();

/** 每个业务入口独立校验；不能通过通用 channel 调用未登记方法。 */
export const PARAMS = {
  ...V019_PARAMS,
  'app.getInfo': empty,
  'app.checkUpdate': empty,
  'app.downloadUpdate': empty,
  'app.cancelUpdateDownload': empty,
  'app.requestQuit': empty,
  'app.reconnect': empty,
  'app.reload': empty,
  'app.openExternal': z.object({ url: z.url().max(2048) }).strict(),
  ...V0114_PARAMS,
  ...V0115_PARAMS,
  ...V0116_PARAMS,
  ...V0118_PARAM_SCHEMAS,
  'project.tools': projectRequest,
  'bots.workbench': botParams,
  'preferences.read': empty,
  'preferences.update': preferencesPatch,
  'workspace.openDefault': empty,
  'workspace.pick': empty,
  'workspace.addProject': z
    .object({
      workspaceId: id,
      name: ProjectNameSchema,
      trustToken: id,
      acceptTrust: z.boolean(),
    })
    .strict(),
  'workspace.openRecent': z.object({ recentId: id }).strict(),
  'workspace.confirmTrust': z
    .object({ workspaceId: id, trustToken: id, accept: z.boolean() })
    .strict(),
  'settings.read': z.object({ workspaceId: id.optional() }).strict(),
  /** 一次落盘：配置与密钥一起写进本地 settings.json，不做预览令牌或二次提交。 */
  'settings.saveProfile': z
    .object({
      profile,
      /** 本次输入的新密钥；留空则沿用同组已存凭证，都不存在时由 host 拒绝保存。 */
      apiKey: z.string().min(1).max(32_768).optional(),
      editId: id.optional(),
    })
    .strict(),
  /**
   * 批量原子保存多模型草稿并同步停用取消勾选的同端点已有模型：
   * 单次事务落盘 settings.json，按端点+协议+模型名自动去重，同组共享一份 API Key。
   */
  'settings.saveProfiles': z
    .object({
      profiles: z.array(profile).max(200),
      /** 取消勾选的已有模型 id 列表：仅置为 disabled=true 并迁移默认/路由引用，不物理删除。 */
      disableIds: z.array(id).max(200).optional(),
      /** 本次输入的新密钥；留空沿用同组已存凭证，写入时同凭证组只留一份。 */
      apiKey: z.string().min(1).max(32_768).optional(),
    })
    .strict()
    .refine((value) => value.profiles.length > 0 || (value.disableIds?.length ?? 0) > 0, {
      message: 'profiles or disableIds must be non-empty',
    }),
  'settings.listModels': z
    .object({
      baseURL: z.url(),
      /** 本次输入的临时密钥，不落盘；留空时由 host 按 profileId 复用已存凭证。 */
      apiKey: z.string().min(1).max(32_768).optional(),
      profileId: id.optional(),
      /** 端点协议族；决定鉴权头形状（anthropic 需 x-api-key），缺省按已存 Profile 或 openai-compatible。 */
      provider: z.enum(['openai-compatible', 'anthropic', 'openai-responses']).optional(),
    })
    .strict(),
  'settings.setDefault': z.object({ profileId: id }).strict(),
  /** 只允许三个常规档位；FullAccess 必须由本次会话显式确认，不能写进全局默认。 */
  'settings.setPermissionMode': z.object({ mode: z.enum(['Approval', 'Plan', 'Auto']) }).strict(),
  /** 启用/停用单个模型；停用当前默认模型时由 host 迁移默认与路由引用。 */
  'settings.setEnabled': z.object({ profileId: id, enabled: z.boolean() }).strict(),
  /** 删除模型：自定义模型移除条目，内置模型只写停用态并保留已存密钥。 */
  'settings.deleteProfile': z.object({ profileId: id }).strict(),
  /** 探测一次连接：复用已存或免密钥端点，只发 GET /models 请求。 */
  'settings.testProfile': z.object({ profileId: id }).strict(),
  'settings.setRouting': z
    .object({
      role: z.enum(['planning', 'execution', 'fast', 'summary']),
      profileId: id.optional(),
    })
    .strict(),

  'resources.readMcp': z.object({ workspaceId: id }).strict(),
  'resources.saveMcpServer': z
    .object({
      workspaceId: id,
      /** 写入目标；项目级要求已信任，宿主事务内强制校验，未信任必然失败。 */
      scope: z.enum(['global', 'project']).optional(),
      /** 编辑模式提供原名称；新增时省略。编辑保留声明中面板外的字段（env/headers/required）。 */
      editName: z
        .string()
        .regex(/^[a-zA-Z0-9_-]{1,64}$/)
        .optional(),
      /**
       * 原传输声明不满足面板编辑条件（快照未提供未脱敏回填面）时置位：
       * 服务端保留原 type/command/args/url 原文，仅允许改名与启停。
       */
      keepTransport: z.boolean().optional(),
      draft: z
        .object({
          name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
          type: z.enum(['stdio', 'http']),
          command: z.string().min(1).max(4096).optional(),
          args: z.array(z.string().max(4096)).max(64).optional(),
          url: z.string().min(1).max(4096).optional(),
          enabled: z.boolean().optional(),
        })
        .strict(),
    })
    .strict(),
  'resources.deleteMcpServer': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']).optional(),
      name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    })
    .strict(),
  'resources.toggleMcpServer': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']).optional(),
      name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
      enabled: z.boolean(),
    })
    .strict(),
  /** 逐服务器启动批准：绑定当前配置摘要，不回显任何配置值。 */
  'resources.approveMcpServer': z
    .object({
      workspaceId: id,
      name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    })
    .strict(),
  'resources.revokeMcpServer': z
    .object({
      workspaceId: id,
      name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    })
    .strict(),
  /** MCP 导入预览；只扫描一次，不预热也不轮询外部配置文件。 */
  'resources.inspectMcpImport': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']).optional(),
    })
    .strict(),
  /** 执行 MCP 导入：只传来源身份与目标作用域，配置正文由宿主重新扫描得到。 */
  'resources.importMcp': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']),
      items: z
        .array(
          z
            .object({
              harness: mcpImportHarness,
              name: z.string().min(1).max(256),
              expectedSourceRef: z.string().min(1).max(4096),
            })
            .strict(),
        )
        .max(200),
      overwrite: z.boolean().optional(),
    })
    .strict(),
  'resources.readSkills': z.object({ workspaceId: id }).strict(),
  'resources.setSkillsEnabled': z.object({ workspaceId: id, enabled: z.boolean() }).strict(),
  'resources.setSkillDisabled': z
    .object({
      workspaceId: id,
      name: z.string().min(1).max(128),
      disabled: z.boolean(),
    })
    .strict(),
  'resources.inspectSkills': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']).optional(),
    })
    .strict(),
  /** 只传来源身份，不传正文；`items` 为空数组表示导入全部候选。 */
  'resources.importSkills': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']),
      items: z
        .array(
          z
            .object({
              harness: skillHarness,
              name: z.string().min(1).max(128),
              expectedSourceRef: z.string().min(1).max(4096),
            })
            .strict(),
        )
        .max(200),
      overwrite: z.boolean().optional(),
    })
    .strict(),
  /** 远程安装：只接受 github: 或 codeload.github.com HTTPS 来源，宿主再做下载与归档门禁。 */
  'resources.installRemoteSkill': z
    .object({
      workspaceId: id,
      source: z.string().min(1).max(4096),
      skill: z
        .string()
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
        .optional(),
      scope: z.enum(['global', 'project']),
      force: z.boolean().optional(),
    })
    .strict(),
  /** 远程更新：`all` 与 `name` 互斥；只更新带 v2 溯源条的技能。 */
  'resources.updateRemoteSkill': z
    .object({
      workspaceId: id,
      name: z
        .string()
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
        .optional(),
      all: z.boolean().optional(),
      scope: z.enum(['global', 'project']),
    })
    .strict(),
  'resources.uninstallRemoteSkill': z
    .object({
      workspaceId: id,
      name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      scope: z.enum(['global', 'project']),
    })
    .strict(),
  'resources.readPlugins': z.object({ workspaceId: id }).strict(),
  'resources.togglePlugin': z
    .object({
      workspaceId: id,
      pluginId: z.string().min(1).max(128),
      scope: z.enum(['project', 'global']),
      enabled: z.boolean(),
    })
    .strict(),
  'resources.approveProjectPlugin': z
    .object({
      workspaceId: id,
      pluginId: z.string().min(1).max(128),
      expectedSha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
  'resources.readAgents': z.object({ workspaceId: id }).strict(),
  'resources.inspectAgent': z
    .object({
      workspaceId: id,
      name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    })
    .strict(),
  /** 跨生态代理导入预览；来源只以 sha256 摘要回传，不回显绝对路径。 */
  'resources.scanAgentImports': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']),
    })
    .strict(),
  /** 执行代理导入：只传摘要与目标作用域，正文由宿主按来源重新读取。 */
  'resources.importAgents': z
    .object({
      workspaceId: id,
      scope: z.enum(['global', 'project']),
      items: z
        .array(
          z
            .object({
              harness: z.enum(['claude-code', 'codex', 'opencode']),
              name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
              sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
            })
            .strict(),
        )
        .max(256),
      overwrite: z.boolean().optional(),
    })
    .strict(),
  /**
   * 读取项目记忆；`workspaceRoot` 由宿主按 workspaceId 的登记根解析，页面不传裸绝对路径。
   * `sessionId` 仅用于跟随已打开会话的工作树归属，缺省时按项目根归并，仍是同一 project-key。
   */
  'memory.state': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
    })
    .strict(),
  /** 写入或删除记忆文件；默认目标为 `MEMORY.md`，`createOnly` 在同名文件存在时拒绝覆盖。 */
  'memory.write': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      path: text.optional(),
      content: z.string().max(131072).optional(),
      delete: z.boolean().optional(),
      createOnly: z.boolean().optional(),
    })
    .strict(),
  /** 读取单个主题笔记正文（桌面专用只读面，宿主按记忆根目录做路径越界校验）。 */
  'memory.read': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      path: text,
    })
    .strict(),
  /** 7/30 天洞察快照；`days` 限定 1..90，缺省按 7 天窗口。 */
  'insights.snapshot': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      days: z.number().int().min(1).max(90).optional(),
    })
    .strict(),
  /** 删除派生索引并完整重建近 90 天统计，返回重建后的 7 天窗口快照。 */
  'insights.rebuild': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
    })
    .strict(),
  'session.list': z
    .object({
      workspaceId: id,
      page: z.number().int().positive().default(1),
      query: z.string().trim().max(128).optional(),
    })
    .strict(),
  /** 只返回已归档会话；列表页与过滤都在 Host 侧完成，页面不自行拼装分页。 */
  'session.archived': z
    .object({ workspaceId: id, page: z.number().int().positive().default(1) })
    .strict(),
  /** 只读预览单条归档会话的正文与工具摘要，不解除归档状态、不驻留活跃句柄。 */
  'session.readArchived': conversation,
  'session.runtimeSubscribe': z.object({ subscriptionId: z.uuid() }).strict(),
  'session.runtimeUnsubscribe': z.object({ subscriptionId: z.uuid() }).strict(),
  'session.inspect': session.extend({ subscriptionId: z.uuid() }),
  'session.create': z
    .object({
      workspaceId: id,
      profileId: id.optional(),
      worktree: worktreeCreateOption.optional(),
    })
    .strict(),
  'session.open': z.object({ workspaceId: id, conversationId: id }).strict(),
  'session.close': session,
  /** 只追加 archive_state 控制记录，历史正文保持不动，可 restore 还原。 */
  'session.archive': conversation,
  'session.restore': conversation,
  /** 物理删除正文与缓存，不可逆；Host 会先拒绝仍在运行的会话。 */
  'session.delete': conversation,
  'session.configure': session.extend({
    profileId: id.optional(),
    role: role.optional(),
    mode: mode.optional(),
    confirmFullAccess: z.boolean().optional(),
  }),
  /** 标题是独立耐久记录：先 trim 再落盘，运行中的会话也可改名，不打断任务。 */
  'session.rename': conversation.extend({
    title: z.string().trim().min(1).max(200),
  }),
  /** 置顶只写控制记录并改变列表次序，不改活动时间，因此不需要停止在途任务。 */
  'session.pin': conversation.extend({ pinned: z.boolean() }),
  /** 会话看板只读聚合；每次按当前 canonical 历史重算，页面只消费聚合结果。 */
  'session.evidence': session,
  /** 按需上下文探针：同时覆盖受管本地会话与外部代理会话优雅降级。 */
  'session.contextInspect': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      externalSessionId: id.optional(),
    })
    .strict(),
  /** 在当前分支或指定记录处分叉并自动生成前序背景摘要。 */
  'session.branchWithSummary': conversation.extend({
    branchName: z.string().trim().min(1).max(128).optional(),
    baseRecordId: id.optional(),
  }),
  /** 提交或跳过 `ask_question` 结构化交互澄清卡答案。 */
  'session.answerQuestion': session.extend({
    requestId: id,
    resolution: questionResolutionSchema,
  }),
  'run.start': session
    .extend({
      operationId: z.uuid(),
      input: z.string().max(512_000),
      /** 重试：宿主先截断上一轮再按同一输入重跑；缺省为普通发送。 */
      regenerate: z.boolean().optional(),
      /** 重试时是否同步按检查点还原上一轮归因磁盘文件。 */
      restoreFiles: z.boolean().optional(),
      /** 还原检查点命中手动改动冲突时是否强制覆盖。 */
      force: z.boolean().optional(),
      /** 重试时可选指定历史轮次用户消息 ID；缺省重试最后一轮。 */
      targetMessageId: id.optional(),
      /** 跨代理接力上下文：以受控 `promptSource` 注入请求，不在用户气泡平铺历史文本。 */
      handoff: handoffPayload.optional(),
      /** 跨会话/跨项目文件引用身份选择（客户端只传身份，宿主在运行锁内读取冻结并脱敏展开）。 */
      references: z.array(v0116ReferenceSelectionSchema).max(16).optional(),
      /** 已入库的多模态图片附件元数据列表（单条消息上限 5 张）。 */
      attachments: z.array(imageAttachmentSchema).max(5).optional(),
      /** 随本轮原子绑定的多 Agent 协作审查意图。 */
      collaboration: inlineCollaborationIntentSchema.optional(),
    })
    .refine((data) => data.input.length > 0 || (data.attachments?.length ?? 0) > 0, {
      message: 'Either text input or image attachments must be provided',
    }),
  'media.stageBlob': z
    .object({
      base64: z.string().min(1).max(700_000),
      name: z.string().max(256).optional(),
      sourcePath: z.string().max(1024).optional(),
    })
    .strict(),
  'media.stageBlobChunk': z
    .object({
      uploadId: z.uuid(),
      index: z.number().int().nonnegative(),
      total: z.number().int().min(1).max(32),
      chunk: z.string().min(1).max(600_000),
      name: z.string().max(256).optional(),
      sourcePath: z.string().max(1024).optional(),
    })
    .strict(),
  'media.stageWorkspaceFile': z
    .object({
      workspaceId: id,
      relativePath: z.string().min(1).max(1024),
      worktreeId: id.optional(),
    })
    .strict(),
  'media.readBlobDataUrl': z
    .object({
      blobSha256: z.string().regex(/^[a-f0-9]{64}$/),
      mediaType: imageMediaTypeSchema,
      chunkIndex: z.number().int().nonnegative().optional(),
    })
    .strict(),
  /** 专用重生上一轮或指定历史轮次回答入口；支持原子联动回退目标轮次检查点文件。 */
  'run.regenerate': session.extend({
    operationId: z.uuid().optional(),
    input: z.string().max(512_000).optional(),
    restoreFiles: z.boolean().optional(),
    force: z.boolean().optional(),
    targetMessageId: id.optional(),
  }),
  'run.cancel': session.extend({ runId: id }),
  'run.status': session,
  'approval.reply': session.extend({
    approvalId: id,
    runId: id,
    choice: z.enum([
      'allow_once',
      'allow_session',
      'allow_project',
      'allow_global',
      'deny_once',
      'deny_session',
      'cancel',
    ]),
  }),
  'run.swarm': swarmRequest,
  'run.command': session.extend({ input: z.string().min(1).max(4096) }).strict(),
  'run.commandList': empty,
  /** 仅返回当前会话可调用的技能，与 CLI 补全一致。诊断与激活信息走 session.inspect。 */
  'run.skillCatalog': session,
  /** 命令交互应答：question/select/readSecret 的对话框回传；value 缺省视为取消。 */
  'interaction.reply': session.extend({
    requestId: id,
    value: z.string().max(32_768).optional(),
  }),
  /** 沙箱内文件路径枚举（相对路径清单），供 composer `@` 文件补全与工作台 `Files` 树使用；支持服务端搜索与指定受管工作树。 */
  'workspace.listFiles': z
    .object({
      workspaceId: id,
      query: z.string().max(512).optional(),
      worktreeId: id.optional(),
    })
    .strict(),
  /** 工作台 `Files` 标签只读读取单个工作区或受管工作树文件（512 KiB 封顶，硬禁区拦截 `.kapibala` 与敏感 `.env`）。 */
  'workspace.readFile': z
    .object({
      workspaceId: id,
      path: z.string().min(1).max(4096),
      worktreeId: id.optional(),
    })
    .strict(),
  'checkpoint.list': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      conversationId: id.optional(),
      externalSessionId: id.optional(),
    })
    .strict(),
  'checkpoint.diff': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      conversationId: id.optional(),
      externalSessionId: id.optional(),
      ordinal: z.number().int().nonnegative().optional(),
      fromOrdinal: z.number().int().nonnegative().optional(),
      toOrdinal: z.number().int().nonnegative().optional(),
      includeLiveWorktree: z.boolean().optional(),
    })
    .strict(),
  'checkpoint.restore': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      conversationId: id.optional(),
      externalSessionId: id.optional(),
      targetOrdinal: z.number().int().min(-1),
      force: z.boolean().optional(),
    })
    .strict(),
  'worktree.list': z.object({ workspaceId: id }).strict(),
  'worktree.checkout': z
    .object({ workspaceId: id, branch: id, create: z.boolean().optional() })
    .strict(),
  'worktree.create': z
    .object({
      workspaceId: id,
      name: z.string().max(200).optional(),
      branch: z.string().min(1).max(256).optional(),
      baseRef: z.string().min(1).max(256).optional(),
    })
    .strict(),
  'worktree.status': z.object({ workspaceId: id, id }).strict(),
  'worktree.diff': z.object({ workspaceId: id, id }).strict(),
  'worktree.previewMerge': z.object({ workspaceId: id, id }).strict(),
  'worktree.applyMerge': z
    .object({
      workspaceId: id,
      id,
      previewToken: id,
      commitMessage: z.string().min(1).max(4096).optional(),
    })
    .strict(),
  'worktree.remove': z.object({ workspaceId: id, id, force: z.boolean().optional() }).strict(),
  'terminal.listShells': z.object({ workspaceId: id }).strict(),
  'terminal.ensure': z
    .object({
      workspaceId: id,
      sessionKey: id,
      shellId: id.optional(),
      cols: z.number().int().min(2).max(500).optional(),
      rows: z.number().int().min(1).max(200).optional(),
    })
    .strict(),
  'terminal.create': z
    .object({
      workspaceId: id,
      sessionKey: id,
      shellId: id.optional(),
      replaceTerminalId: id.optional(),
      cols: z.number().int().min(2).max(500).optional(),
      rows: z.number().int().min(1).max(200).optional(),
    })
    .strict(),
  'terminal.write': z
    .object({
      workspaceId: id,
      sessionKey: id,
      terminalId: id,
      data: z.string().max(65_536),
    })
    .strict(),
  'terminal.resize': z
    .object({
      workspaceId: id,
      sessionKey: id,
      terminalId: id,
      cols: z.number().int().min(2).max(500),
      rows: z.number().int().min(1).max(200),
    })
    .strict(),
  'terminal.clear': z
    .object({
      workspaceId: id,
      sessionKey: id,
      terminalId: id,
    })
    .strict(),
  'terminal.close': z
    .object({
      workspaceId: id,
      sessionKey: id,
      terminalId: id,
    })
    .strict(),
  'external.harnesses': z.object({ workspaceId: id.optional() }).strict(),
  'external.quota': z.object({ workspaceId: id, harnessId: id }).strict(),
  'external.saveHarness': z
    .object({
      id,
      builtin: z.boolean(),
      name: z.string().min(1).max(128).optional(),
      command: z.string().max(4096).optional(),
      args: z.array(z.string().max(4096)).max(128).optional(),
      envFrom: z.array(id).max(64).optional(),
      registryId: id.optional(),
      enabled: z.boolean().optional(),
    })
    .strict(),
  'external.resetHarness': z.object({ id }).strict(),
  'external.toggleHarness': z.object({ id, enabled: z.boolean() }).strict(),
  'external.deleteHarness': z.object({ id }).strict(),
  'external.testHarness': z
    .object({
      id: id.optional(),
      workspaceId: id.optional(),
      draft: z
        .object({
          name: z.string().min(1).max(128),
          command: z.string().min(1).max(4096),
          args: z.array(z.string().max(4096)).max(128),
          envFrom: z.array(id).max(64).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  'external.list': z.object({ workspaceId: id }).strict(),
  'external.open': z
    .object({
      workspaceId: id,
      harnessId: id,
      title: z.string().max(200).optional(),
      prompt: z.string().max(512_000).optional(),
      modelId: z.string().min(1).max(256).optional(),
      modeId: z.string().min(1).max(256).optional(),
      thoughtLevel: z.string().min(1).max(256).optional(),
      handoff: handoffPayload.optional(),
      worktree: worktreeCreateOption.optional(),
      references: z.array(v0116ReferenceSelectionSchema).max(16).optional(),
      collaboration: inlineCollaborationIntentSchema.optional(),
    })
    .strict(),
  'external.snapshot': session,
  'external.subscribe': session.extend({ subscriptionId: z.uuid() }),
  'external.unsubscribe': z.object({ subscriptionId: z.uuid() }).strict(),
  'external.prompt': session.extend({
    text: z.string().min(1).max(512_000),
    configOverrides: z
      .object({
        modelId: z.string().min(1).max(256).optional(),
        modeId: z.string().min(1).max(256).optional(),
        thoughtLevel: z.string().min(1).max(256).optional(),
      })
      .strict()
      .optional(),
    handoff: handoffPayload.optional(),
    references: z.array(v0116ReferenceSelectionSchema).max(16).optional(),
    collaboration: inlineCollaborationIntentSchema.optional(),
  }),
  'external.setConfig': session.extend({
    configId: z.string().min(1).max(128),
    category: externalConfigCategory,
    value: z.string().min(1).max(256),
  }),
  'external.approve': session.extend({
    approvalId: id,
    optionId: id.optional(),
    cancel: z.boolean().optional(),
  }),
  'external.cancel': session,
  'external.close': session,
  'external.delete': session,
  'presentation.subscribe': session.extend({ subscriptionId: z.uuid() }),
  'presentation.unsubscribe': session.extend({ subscriptionId: z.uuid() }),
  'presentation.resync': session.extend({ subscriptionId: z.uuid() }),
  'presentation.installed': session.extend({
    subscriptionId: z.uuid(),
    snapshotId: id,
    sequence: z.number().int().nonnegative(),
  }),
  'diagnostics.queryLogs': z
    .object({
      channel: z.enum(['all', 'operation', 'audit']).optional(),
      minLevel: z.enum(['trace', 'debug', 'info', 'warn', 'error']).optional(),
      domain: z.string().max(64).optional(),
      sessionId: z.string().max(256).optional(),
      keyword: z.string().max(256).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    })
    .strict(),
  'diagnostics.getLogStats': empty,
  'diagnostics.openLogsDir': empty,
  'diagnostics.exportBundle': empty,
  'diagnostics.reportClientError': z
    .object({
      source: z.enum(['error-boundary', 'uncaught-error', 'unhandled-rejection']),
      errorName: z.string().max(256),
      surface: z.string().max(512).optional(),
      message: z.string().max(2000).optional(),
      componentStack: z.string().max(8192).optional(),
    })
    .strict(),
  /** 仅允许 Main 进程向 Agent Host 调用以打包脱敏诊断包，页面直连一律在 Main 拒绝。 */
  'diagnostics.buildBundle': z
    .object({
      appVersion: z.string().max(128),
      platform: z.string().max(64),
      arch: z.string().max(64),
    })
    .strict(),
  /** 仅允许 Main 进程将窗口/守护生命周期事件转发给 Agent Host 落盘。 */
  'diagnostics.recordMainEvent': z
    .object({
      level: z.enum(['info', 'warn', 'error']),
      event: z.string().min(1).max(120),
      sessionId: z.string().max(256).optional(),
      fields: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
        .optional(),
    })
    .strict(),
  'permissions.list': z
    .object({
      workspaceId: id.optional(),
      sessionId: id.optional(),
    })
    .strict(),
  'permissions.upsert': z
    .object({
      workspaceId: id.optional(),
      sessionId: id.optional(),
      scope: permissionRuleScopeSchema,
      rule: permissionRuleInputSchema,
    })
    .strict(),
  'permissions.remove': z
    .object({
      workspaceId: id.optional(),
      sessionId: id.optional(),
      scope: permissionRuleScopeSchema,
      ruleId: id,
    })
    .strict(),
  'permissions.approveProject': z
    .object({
      workspaceId: id,
      sessionId: id.optional(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/i),
    })
    .strict(),
  'hooks.list': z
    .object({
      workspaceId: id.optional(),
    })
    .strict(),
  'hooks.toggle': z
    .object({
      workspaceId: id.optional(),
      hookId: id,
      enabled: z.boolean(),
      scope: hookScopeSchema.optional(),
    })
    .strict(),
  'hooks.approveProject': z
    .object({
      workspaceId: id,
      sha256: z.string().regex(/^[a-f0-9]{64}$/i),
    })
    .strict(),
} as const;
/** 公开业务方法全集，内部 Host 管理命令不在其中。 */
export type Method = keyof typeof PARAMS;
/** 调用参数从运行时契约推导，防止类型与校验维护两份。 */
export type Params<M extends Method> = z.infer<(typeof PARAMS)[M]>;

const logScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const logProcessSchema = z.enum(['cli', 'daemon', 'sdk', 'main', 'agent-host', 'renderer']);
/** 脱敏结构化日志事件只读载荷 Schema（严格限制标量字段，零凭证与多行原文）。 */
export const LogEventSchema = z
  .object({
    schemaVersion: z.literal(1),
    timestamp: text,
    level: z.enum(['trace', 'debug', 'info', 'warn', 'error']),
    channel: z.enum(['operation', 'audit']),
    domain: z.string().max(64).optional(),
    process: logProcessSchema.optional(),
    event: z.string().min(1).max(200),
    sessionId: z.string().max(256),
    conversationId: z.string().max(256).optional(),
    runId: z.string().max(256).optional(),
    operationId: z.string().max(256).optional(),
    toolUseId: z.string().max(256).optional(),
    fields: z.record(z.string(), logScalarSchema),
  })
  .strict();
/** 双通道日志磁盘占用与今日告警计数 Schema。 */
export const LogStatsSchema = z
  .object({
    logsBytes: z.number().int().nonnegative(),
    auditBytes: z.number().int().nonnegative(),
    logsFileCount: z.number().int().nonnegative(),
    auditFileCount: z.number().int().nonnegative(),
    todayWarnCount: z.number().int().nonnegative(),
    todayErrorCount: z.number().int().nonnegative(),
    auditEventCount: z.number().int().nonnegative(),
  })
  .strict();
/** 脱敏诊断导出包 Schema（与 `ViewDiagnosticBundle` 严格同构，不含任何密钥、裸路径或对话正文）。 */
export const DiagnosticBundleSchema = z
  .object({
    schemaVersion: z.literal(1),
    generatedAt: text,
    appVersion: text,
    platform: text,
    arch: text,
    nodeVersion: text,
    stats: LogStatsSchema,
    recentIssues: z.array(LogEventSchema).max(200),
    recentAudit: z.array(LogEventSchema).max(200),
  })
  .strict();

const contextCategoryKeySchema = z.enum([
  'system',
  'tools',
  'injections',
  'skills',
  'user',
  'thinking',
  'assistant',
  'toolResults',
]);
const currencyLedgerSchema = z
  .object({
    CNY: z.number().nonnegative().optional(),
    USD: z.number().nonnegative().optional(),
  })
  .strict();
const contextTrendPointSchema = z
  .object({
    index: z.number().int().nonnegative(),
    kind: z.enum(['step', 'turn']),
    label: text,
    totalTokens: z.number().int().nonnegative(),
    deltaTokens: z.number().int(),
    promptTokens: z.number().int().nonnegative(),
    completionTokens: z.number().int().nonnegative(),
    cachedTokens: z.number().int().nonnegative(),
    flags: z.array(z.enum(['injection', 'compaction', 'prune', 'modelSwitch'])).max(16),
  })
  .strict();
/** 工作台「上下文」Tab 的只读 8 维构成与编队账本 Schema（与 `ViewContextInspection` 同构）。 */
export const ContextInspectionSchema = z
  .object({
    sessionId: id,
    isExternal: z.boolean(),
    externalNote: text.optional(),
    modelId: text,
    modelLabel: text,
    providerFamily: text,
    supportsVision: z.boolean(),
    contextWindowTokens: z.number().int().nonnegative(),
    compactionThresholdTokens: z.number().int().nonnegative(),
    usedTokens: z.number().int().nonnegative(),
    usageRatio: z.number().nonnegative(),
    turnCount: z.number().int().nonnegative(),
    stepCount: z.number().int().nonnegative(),
    skillLoadCount: z.number().int().nonnegative(),
    modelReplyCount: z.number().int().nonnegative(),
    eventsSummary: z
      .object({
        injections: z.number().int().nonnegative(),
        compactions: z.number().int().nonnegative(),
        prunes: z.number().int().nonnegative(),
        modelSwitches: z.number().int().nonnegative(),
      })
      .strict(),
    ioSummary: z
      .object({
        userPrompts: z.number().int().nonnegative(),
        fileReads: z.number().int().nonnegative(),
        fileWrites: z.number().int().nonnegative(),
        shellCommands: z.number().int().nonnegative(),
        toolCalls: z.number().int().nonnegative(),
      })
      .strict(),
    fleet: z
      .object({
        currentAgent: z
          .object({
            tokens: z.number().int().nonnegative(),
            promptTokens: z.number().int().nonnegative(),
            completionTokens: z.number().int().nonnegative(),
            cachedTokens: z.number().int().nonnegative(),
            cacheCreationTokens: z.number().int().nonnegative(),
            cachedRatio: z.number().nonnegative(),
            costFormatted: text,
            costsByCurrency: currencyLedgerSchema.optional(),
            costAvailable: z.boolean(),
          })
          .strict(),
        subagents: z
          .array(
            z
              .object({
                agentId: text,
                sessionId: id.optional(),
                label: text,
                role: text,
                kind: z.enum(['ephemeral', 'detached']),
                status: text,
                tokens: z.number().int().nonnegative(),
                costFormatted: text,
                costsByCurrency: currencyLedgerSchema.optional(),
              })
              .strict(),
          )
          .max(200),
        totalTokens: z.number().int().nonnegative(),
        totalCostFormatted: text,
        totalCostsByCurrency: currencyLedgerSchema.optional(),
        costAvailable: z.boolean(),
      })
      .strict(),
    categories: z
      .array(
        z
          .object({
            key: contextCategoryKeySchema,
            tokens: z.number().int().nonnegative(),
            ratio: z.number().nonnegative(),
            itemCount: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(16),
    toolSchemas: z
      .array(
        z
          .object({
            name: text,
            source: text,
            tokens: z.number().int().nonnegative(),
            descriptionPreview: text,
          })
          .strict(),
      )
      .max(1000),
    timing: z
      .object({
        waitDurationMs: z.number().nonnegative(),
        thinkingDurationMs: z.number().nonnegative(),
        generationDurationMs: z.number().nonnegative(),
        toolDurationMs: z.number().nonnegative(),
        totalDurationMs: z.number().nonnegative(),
        throughputTokPerSec: z.number().nonnegative().nullable(),
      })
      .strict(),
    stepTrends: z.array(contextTrendPointSchema).max(2000),
    turnTrends: z.array(contextTrendPointSchema).max(2000),
    browserItems: z
      .array(
        z
          .object({
            id: text,
            sequence: z.number().int().nonnegative(),
            category: contextCategoryKeySchema,
            title: text,
            subtitle: text.optional(),
            sourceTag: text.optional(),
            tokens: z.number().int().nonnegative(),
            shareRatio: z.number().nonnegative(),
            pruned: z.boolean().optional(),
            isNewInLatestTurn: z.boolean().optional(),
            preview: text,
            attachment: imageAttachmentSchema.optional(),
          })
          .strict(),
      )
      .max(5000),
  })
  .strict();

/** 每个回复同样校验白名单；不把原始历史或设置对象反传给页面。 */
const gitBranches = z
  .object({ currentBranch: id.optional(), branches: z.array(id).max(500) })
  .strict();

export const RESULTS = {
  ...V019_RESULTS,
  'app.checkUpdate': updateCheckResult,
  'app.downloadUpdate': updateDownloadResult,
  'app.cancelUpdateDownload': empty,
  'app.getInfo': z
    .object({
      name: text,
      version: text,
      testBuild: z.boolean(),
      hostInstanceId: id,
      controlEpoch: z.number(),
      platform: text,
      runtimes: z.object({ electron: text, node: text, chrome: text }).strict(),
      notifications: z.boolean(),
      tray: z.boolean(),
    })
    .strict(),
  'app.requestQuit': empty,
  'app.reconnect': empty,
  'app.reload': empty,
  'app.openExternal': empty,
  ...V0114_RESULTS,
  ...V0115_RESULTS,
  ...V0116_RESULTS,
  ...V0118_RESULT_SCHEMAS,
  'project.tools': projectView,
  'bots.workbench': botResult,
  'preferences.read': DesktopPreferencesSchema,
  'preferences.update': empty,
  'workspace.openDefault': workspace,
  'workspace.pick': workspace.nullable(),
  'workspace.addProject': workspace,
  'workspace.openRecent': workspace,
  'workspace.confirmTrust': workspace,
  'settings.read': settings,
  /** 保存后回读的落盘结果，页面用它刷新选中项，不必再发一次 settings.read。 */
  'settings.saveProfile': z.object({ profile: publicProfile }).strict(),
  /** 批量保存后回读的受影响模型列表与变更统计。 */
  'settings.saveProfiles': z
    .object({
      profiles: z.array(publicProfile),
      addedCount: z.number().int().min(0),
      enabledCount: z.number().int().min(0),
      disabledCount: z.number().int().min(0),
    })
    .strict(),
  /** 端点返回的模型 id 清单；条目数与长度由 host 设上限，只用于页面选择，不落盘。 */
  'settings.listModels': z.object({ models: z.array(text).max(500) }).strict(),
  'settings.setDefault': empty,
  'settings.setPermissionMode': empty,
  'settings.setEnabled': empty,
  'settings.deleteProfile': empty,
  /** ok=false 时 message 已是可展示的中文短句，页面直接渲染。 */
  'settings.testProfile': z.object({ ok: z.boolean(), message: text }).strict(),
  'settings.setRouting': empty,
  'resources.readMcp': mcpSnapshot,
  'resources.saveMcpServer': mcpSnapshot,
  'resources.deleteMcpServer': mcpSnapshot,
  'resources.toggleMcpServer': mcpSnapshot,
  'resources.approveMcpServer': mcpSnapshot,
  'resources.revokeMcpServer': mcpSnapshot,
  'resources.inspectMcpImport': mcpImportScan,
  'resources.importMcp': mcpImportResult,
  'resources.readSkills': skillsSnapshot,
  'resources.setSkillsEnabled': skillsSnapshot,
  'resources.setSkillDisabled': skillsSnapshot,
  'resources.inspectSkills': skillImportScan,
  'resources.importSkills': skillImportResult,
  'resources.installRemoteSkill': remoteSkillInstallResult,
  'resources.updateRemoteSkill': remoteSkillUpdateResult,
  'resources.uninstallRemoteSkill': remoteSkillUninstallResult,
  'resources.readPlugins': pluginsSnapshot,
  'resources.togglePlugin': pluginsSnapshot,
  'resources.approveProjectPlugin': pluginsSnapshot,
  'resources.readAgents': agentsSnapshot,
  'resources.inspectAgent': agentInspect,
  'resources.scanAgentImports': agentImportScan,
  'resources.importAgents': agentImportResult,
  'memory.state': memoryState,
  'memory.write': memoryWriteResult,
  'memory.read': memoryFileContent,
  'insights.snapshot': insightsSnapshot,
  'insights.rebuild': insightsSnapshot,
  'session.list': historyList,
  'session.archived': historyList,
  'session.readArchived': archivedSessionPreview,
  'session.runtimeSubscribe': RuntimeSnapshotSchema,
  'session.runtimeUnsubscribe': empty,
  'session.inspect': InspectionSchema,
  'session.create': opened,
  'session.open': opened,
  'session.close': empty,
  'session.archive': empty,
  'session.restore': empty,
  'session.delete': empty,
  'session.configure': opened.shape.configuration,
  'session.rename': empty,
  'session.pin': empty,
  'session.evidence': evidence,
  'session.contextInspect': ContextInspectionSchema,
  'session.branchWithSummary': z.object({ branchId: id, summary: text }).strict(),
  'session.answerQuestion': z.object({ resolved: z.literal(true) }).strict(),
  'run.start': runReceipt,
  'media.stageBlob': imageAttachmentSchema,
  'media.stageBlobChunk': z
    .object({
      done: z.boolean(),
      attachment: imageAttachmentSchema.optional(),
    })
    .strict(),
  'media.stageWorkspaceFile': imageAttachmentSchema,
  'media.readBlobDataUrl': z
    .object({
      dataUrl: z.string().nullable(),
      totalChunks: z.number().int().min(1).optional(),
      chunk: z.string().optional(),
    })
    .strict(),
  'run.regenerate': runReceipt,
  'run.cancel': runReceipt,
  'run.status': runReceipt.nullable(),
  'approval.reply': empty,
  'run.swarm': swarmResponse,
  'run.command': z.object({ handled: z.boolean(), feedback: z.array(text).max(500) }).strict(),
  'run.commandList': z
    .object({
      commands: z
        .array(
          z
            .object({
              name: z.string().min(1).max(64),
              usage: text,
              description: text,
              interactionLevel: z.enum(['none', 'select', 'question', 'secret']),
            })
            .strict(),
        )
        .max(200),
    })
    .strict(),
  'interaction.reply': empty,
  /**
   * 会话技能目录的有界投影：只含补全面板需要的名称/描述/来源，
   * description 由宿主截断到 256 字符（契约上限放宽留余量）；超限置 truncated。
   */
  'run.skillCatalog': z
    .object({
      /**
       * 会话目录里是否存在技能条目（含不可调用项）；false 表示一个技能都没装。
       * installed 为 true 而 skills 为空 = 有技能但全部被禁用或不可调用，
       * 面板据此展示「已禁用」提示而不是把空目录误报成关闭。
       */
      installed: z.boolean(),
      skills: z
        .array(
          z
            .object({
              name: z.string().min(1).max(64),
              description: z.string().max(300),
              scope: z.enum(['global', 'project', 'builtin']),
            })
            .strict(),
        )
        .max(500),
      truncated: z.boolean(),
    })
    .strict(),
  'workspace.listFiles': z
    .object({
      files: z.array(text).max(5000),
      /** 超出深度/条目预算时截断；页面在补全面板明示「未列全」。 */
      truncated: z.boolean(),
    })
    .strict(),
  'workspace.readFile': z
    .object({
      path: text,
      content: text,
      byteLength: z.number().int().nonnegative(),
      truncated: z.boolean(),
      binary: z.boolean(),
      language: text,
    })
    .strict(),
  'checkpoint.list': z.object({ items: z.array(checkpointItem).max(10_000) }).strict(),
  'checkpoint.diff': z
    .object({
      available: z.boolean(),
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
      truncated: z.boolean(),
      files: z.array(fileDiffItem).max(10_000),
    })
    .strict(),
  'checkpoint.restore': z
    .object({
      status: z.enum(['restored', 'conflict', 'noop']),
      restoredFiles: z.array(text).max(100_000),
      deletedFiles: z.array(text).max(100_000),
      conflicts: z.array(text).max(100_000),
    })
    .strict(),
  'worktree.list': gitBranches
    .partial({ branches: true })
    .extend({ items: z.array(worktreeSummary).max(1000) })
    .strict(),
  'worktree.checkout': gitBranches,
  'worktree.create': worktreeSummary,
  'worktree.status': worktreeStatus,
  'worktree.diff': z
    .object({
      id,
      branch: text,
      baseCommit: id,
      headCommit: id,
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
      truncated: z.boolean(),
      files: z.array(fileDiffItem).max(10_000),
    })
    .strict(),
  'worktree.previewMerge': mergePreview,
  'worktree.applyMerge': z
    .object({
      status: z.enum(['merged', 'conflict']),
      mergedCommit: id.optional(),
      targetBranch: text.optional(),
      conflictedFiles: z.array(text).max(100_000),
    })
    .strict(),
  'worktree.remove': z
    .object({
      removed: z.boolean(),
      reason: z.enum(['dirty', 'unmerged_commits', 'at_risk_ignored_files']).optional(),
      details: z.array(text).max(100_000),
    })
    .strict(),
  'terminal.listShells': z
    .object({
      shells: z.array(terminalShellOption).max(32),
      activeTerminalsCount: z.number().int().nonnegative(),
    })
    .strict(),
  'terminal.ensure': terminalSessionSnapshot,
  'terminal.create': terminalSessionSnapshot,
  'terminal.write': empty,
  'terminal.resize': empty,
  'terminal.clear': empty,
  'terminal.close': terminalSessionSnapshot,
  'external.harnesses': z
    .object({
      harnesses: z.array(externalHarness).max(200),
      templates: z.array(externalTemplate).max(200),
    })
    .strict(),
  'external.saveHarness': z.object({ harnesses: z.array(externalHarness).max(200) }).strict(),
  'external.resetHarness': z.object({ harnesses: z.array(externalHarness).max(200) }).strict(),
  'external.toggleHarness': z.object({ harnesses: z.array(externalHarness).max(200) }).strict(),
  'external.deleteHarness': z.object({ harnesses: z.array(externalHarness).max(200) }).strict(),
  'external.testHarness': externalProbe,
  'external.quota': externalQuotaResult,
  'external.list': z.object({ items: z.array(externalSession).max(100) }).strict(),
  'external.open': externalSnapshot,
  'external.snapshot': externalSnapshot,
  'external.subscribe': externalSnapshot,
  'external.unsubscribe': empty,
  'external.prompt': externalSnapshot,
  'external.setConfig': externalSnapshot,
  'external.approve': empty,
  'external.cancel': empty,
  'external.close': empty,
  'external.archived': z.object({ items: z.array(externalSession).max(100) }).strict(),
  'external.delete': z.object({ deleted: z.boolean() }).strict(),
  'presentation.subscribe': empty,
  'presentation.unsubscribe': empty,
  'presentation.resync': empty,
  'presentation.installed': empty,
  'diagnostics.queryLogs': z.array(LogEventSchema).max(200),
  'diagnostics.getLogStats': LogStatsSchema,
  'diagnostics.openLogsDir': z.object({ opened: z.boolean() }).strict(),
  'diagnostics.exportBundle': z
    .object({
      saved: z.boolean(),
      bundle: DiagnosticBundleSchema,
    })
    .strict(),
  'diagnostics.reportClientError': empty,
  'diagnostics.buildBundle': DiagnosticBundleSchema,
  'diagnostics.recordMainEvent': empty,
  'permissions.list': permissionRulesSnapshotSchema,
  'permissions.upsert': permissionRulesSnapshotSchema,
  'permissions.remove': permissionRulesSnapshotSchema,
  'permissions.approveProject': permissionRulesSnapshotSchema,
  'hooks.list': hooksSnapshotSchema,
  'hooks.toggle': hooksSnapshotSchema,
  'hooks.approveProject': hooksSnapshotSchema,
} as const;
/** 公开回复类型，与具体方法的结果 schema 保持一致。 */
export type Output<M extends Method> = z.infer<(typeof RESULTS)[M]>;
/** 当前登记空间的公共身份；不得由页面自行构造或复用旧 Host 身份。 */
export type Workspace = z.infer<typeof workspace>;
/** 审批显示 DTO；原始受控调用身份仅由 Host 持有。 */
export type Approval = z.infer<typeof approval>;
/** 独立运行状态不携带正文，输出拥塞时仍可查询和停止。 */
export type RunReceipt = z.infer<typeof runReceipt>;
/** 页面通知在接收前校验；分块接收与完整安装是两种不同确认。 */
export const NOTIFICATION = z.discriminatedUnion('type', [
  ...V0118_NOTIFICATIONS,
  projectChanged,
  z
    .object({
      type: z.literal('session.runtimeChanged'),
      subscriptionId: id,
      snapshot: RuntimeSnapshotSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('session.runtimeInvalidated'),
      subscriptionId: id,
    })
    .strict(),
  session.extend({
    type: z.literal('session.inspectionInvalidated'),
    subscriptionId: id,
  }),
  session.extend({
    type: z.literal('session.inspectionChanged'),
    subscriptionId: id,
    snapshot: InspectionSchema,
  }),
  session.extend({
    subscriptionId: id,
    type: z.literal('presentation.chunk'),
    snapshotId: id,
    index: z.number().int().nonnegative(),
    count: z.number().int().positive().max(64),
    totalBytes: z.number().int().positive().max(LIMITS.snapshot),
    sequence: z.number().int().nonnegative(),
    data: text,
  }),
  session.extend({
    subscriptionId: id,
    type: z.literal('presentation.event'),
    event: PresentationEventSchema,
  }),
  session.extend({
    subscriptionId: id,
    type: z.literal('presentation.invalidated'),
    reason: text,
  }),
  approval.extend({ type: z.literal('approval.requested') }),
  // reason 说明审批为何关闭：超时/中止的自动拒绝与用户主动裁决要能区分，
  // 否则前端无法解释「从未见过审批入口却收到 PERMISSION_DENIED」的死锁现场。
  z
    .object({
      type: z.literal('approval.closed'),
      approvalId: id,
      reason: z.enum(['resolved', 'timeout', 'aborted']).optional(),
    })
    .strict(),
  session.extend({
    type: z.literal('interaction.requested'),
    requestId: id,
    kind: z.enum(['question', 'secret', 'select']),
    prompt: text,
    options: z
      .array(z.object({ value: text, label: text }).strict())
      .max(50)
      .optional(),
  }),
  session.extend({
    type: z.literal('interaction.closed'),
    requestId: id,
    reason: z.enum(['resolved', 'timeout', 'aborted']).optional(),
  }),
  session.extend({
    type: z.literal('question.requested'),
    conversationId: id,
    runId: id,
    requestId: id,
    toolCallId: id.optional(),
    questions: z.array(questionItemSchema).min(1).max(4),
  }),
  z
    .object({
      type: z.literal('question.closed'),
      requestId: id,
      reason: z.enum(['resolved', 'aborted']).optional(),
    })
    .strict(),
  z.object({ type: z.literal('run.changed'), receipt: runReceipt }).strict(),
  // 监视终态只带身份与状态：目标路径与文件内容留在宿主侧，系统通知也不需要它们。
  z
    .object({
      type: z.literal('watch.triggered'),
      sessionId: id,
      watchId: id,
      kind: z.enum(['file_change', 'port_ready', 'process_exit', 'ci_status']),
      state: z.enum(['fired', 'timeout', 'cancelled', 'orphaned']),
    })
    .strict(),
  z
    .object({
      type: z.literal('theme.changed'),
      mode: z.enum(['light', 'dark']),
    })
    .strict(),
  z
    .object({
      type: z.literal('preferences.changed'),
      preferences: DesktopPreferencesSchema,
    })
    .strict(),
  // 下载进度只用于界面反馈：主进程节流后发送，丢一帧不影响最终结果（结果走 RPC 回复）。
  z
    .object({
      type: z.literal('update.downloadProgress'),
      downloaded: z.number().int().nonnegative(),
      /** 未知总大小时为 0，页面不得据此计算百分比。 */
      total: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      type: z.literal('external.listChanged'),
      workspaceId: id.optional(),
    })
    .strict(),
  externalSnapshot
    .omit({ messages: true })
    .extend({
      type: z.literal('external.delta'),
      subscriptionId: id,
      sessionId: id,
      baseSequence: z.number().int().nonnegative(),
      messageOrder: z.array(id),
      upsertedMessages: z.array(message),
      removedMessageIds: z.array(id),
    })
    .strict(),
  z
    .object({
      type: z.literal('external.snapshotInvalidated'),
      subscriptionId: id,
      sessionId: id,
    })
    .strict(),
  z
    .object({
      type: z.literal('external.attention'),
      kind: z.enum(['approval_requested', 'turn_completed', 'turn_failed']),
      workspaceId: id,
      sessionId: id,
      title: text,
      harnessName: text,
    })
    .strict(),
  z
    .object({
      type: z.literal('terminal.data'),
      workspaceId: id,
      sessionKey: id,
      terminalId: id,
      data: text,
    })
    .strict(),
  z
    .object({
      type: z.literal('terminal.exit'),
      workspaceId: id,
      sessionKey: id,
      terminalId: id,
      exitCode: z.number().int().nullable(),
    })
    .strict(),
  collaborationUpdatedNotificationSchema,
  z.object({ type: z.literal('host.unavailable'), error }).strict(),
]);
/** 页面通知 Schema 别名，供测试与状态仓库统一引用校验。 */
export const NotificationSchema = NOTIFICATION;
/** 页面只能收到这些安全通知，不暴露 MessagePort 或原始 SessionEvent。 */
export type Notification = z.infer<typeof NOTIFICATION>;
/** 命令交互请求事件（question/select/secret）；应答经 interaction.reply 单点回传。 */
export type InteractionRequest = Extract<Notification, { type: 'interaction.requested' }>;
/** `ask_question` 工具触发的结构化澄清请求通知载荷。 */
export type PendingQuestion = Extract<Notification, { type: 'question.requested' }>;
/** 内部请求只允许登记业务入口；来源和资源归属由 Main/Host 继续校验。 */
export const RequestSchema = z
  .object({
    kind: z.literal('request'),
    requestId: z.uuid(),
    method: z.enum(Object.keys(PARAMS) as [Method, ...Method[]]),
    params: z.unknown(),
  })
  .strict();
/** 回复错误从业务错误 DTO 读取，成功载荷按对应方法二次验证。 */
export const ReplySchema = z.discriminatedUnion('ok', [
  z
    .object({
      kind: z.literal('reply'),
      requestId: id,
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reply'),
      requestId: id,
      ok: z.literal(false),
      error,
    })
    .strict(),
]);
/** 页面注入的 API 由每个命名方法组成；底层请求、通道和端口不暴露。 */
export type DesktopAPI = V019DesktopApiExtension &
  V0114DesktopApiExtension &
  V0115DesktopApiExtension &
  V0116DesktopApiExtension &
  V0118DesktopApiExtension & {
    projectTools?(params: Params<'project.tools'>): Promise<Output<'project.tools'>>;
    bots?(params: Params<'bots.workbench'>): Promise<Output<'bots.workbench'>>;
    /** 首帧仅返回 Main 验证来源后的主题枚举，不访问文件或提供同步业务调用。 */
    initialTheme(): 'light' | 'dark';
    ready(): Promise<void>;
    app: {
      getInfo(): Promise<Output<'app.getInfo'>>;
      /** 用户显式触发的一次性检查；离线或响应异常返回 `unknown`，不影响启动。 */
      checkUpdate(): Promise<Output<'app.checkUpdate'>>;
      /** 下载最近一次检查到的安装包（无参数，URL 只保存在主进程），校验通过后才打开。 */
      downloadUpdate(): Promise<Output<'app.downloadUpdate'>>;
      /** 取消在途下载；没有下载时是空操作。 */
      cancelUpdateDownload(): Promise<void>;
      requestQuit(): Promise<void>;
      reconnect(): Promise<void>;
      reload(): Promise<void>;
      openExternal(url: string): Promise<void>;
      openInEditor(params: Params<'app.openInEditor'>): Promise<Output<'app.openInEditor'>>;
      revealInFolder(params: Params<'app.revealInFolder'>): Promise<void>;
      saveExportFile(params: Params<'app.saveExportFile'>): Promise<Output<'app.saveExportFile'>>;
    };
    preview: {
      /** 登记一份预览文档并取回独立来源的地址；超过预览上限或来源不合法时拒绝。 */
      url(html: string): Promise<string>;
      /**
       * 按路径读取本地图片并返回 data URL；相对路径以传入的 root 解析。
       * 只接受图片扩展名白名单与大小上限内的文件，其余一律拒绝。
       */
      file(params: { path: string; root?: string }): Promise<string>;
      /** 在当前主窗口已校验的沙箱或本机回环预览子帧内一次性拾取 DOM 元素快照；取消返回 `null`。 */
      pickElement?(targetUrl: string): Promise<PickedPreviewElement | null>;
    };
    preferences: {
      read(): Promise<Output<'preferences.read'>>;
      update(patch: 'light' | 'dark' | 'system' | Params<'preferences.update'>): Promise<void>;
    };
    workspace: {
      openDefault(): Promise<Workspace>;
      pick(): Promise<Workspace | null>;
      addProject(params: Params<'workspace.addProject'>): Promise<Workspace>;
      openRecent(recentId: string): Promise<Workspace>;
      confirmTrust(params: Params<'workspace.confirmTrust'>): Promise<Workspace>;
      listFiles(
        workspaceIdOrParams: string | Params<'workspace.listFiles'>,
      ): Promise<Output<'workspace.listFiles'>>;
      readFile(params: Params<'workspace.readFile'>): Promise<Output<'workspace.readFile'>>;
    };
    settings: {
      read(workspaceId?: string): Promise<Output<'settings.read'>>;
      /** 直接写入本地配置并回读结果；不经过预览令牌。 */
      saveProfile(params: Params<'settings.saveProfile'>): Promise<Output<'settings.saveProfile'>>;
      /** 批量原子保存多模型并同步停用取消勾选的同端点已有模型。 */
      saveProfiles(
        params: Params<'settings.saveProfiles'>,
      ): Promise<Output<'settings.saveProfiles'>>;
      /** 只读探测：按 Base URL 拉取模型目录，供自定义端点直接选模型。 */
      listModels(params: Params<'settings.listModels'>): Promise<Output<'settings.listModels'>>;
      setDefault(profileId: string): Promise<void>;
      /** 写入新建会话的默认审批档位；只接受常规档位，完全访问不进全局默认。 */
      setPermissionMode(mode: 'Approval' | 'Plan' | 'Auto'): Promise<void>;
      /** 启用/停用模型；停用后从选择入口消失，配置与密钥保留。 */
      setEnabled(params: Params<'settings.setEnabled'>): Promise<void>;
      /** 删除模型：内置模型等价于停用，自定义模型移除条目。 */
      deleteProfile(profileId: string): Promise<void>;
      /** 探测连接；失败也以 ok=false 正常返回，不当作 RPC 错误。 */
      testProfile(profileId: string): Promise<Output<'settings.testProfile'>>;
      setRouting(params: Params<'settings.setRouting'>): Promise<void>;
    };
    resources: {
      readMcp(workspaceId: string): Promise<Output<'resources.readMcp'>>;
      saveMcpServer(
        params: Params<'resources.saveMcpServer'>,
      ): Promise<Output<'resources.saveMcpServer'>>;
      deleteMcpServer(
        params: Params<'resources.deleteMcpServer'>,
      ): Promise<Output<'resources.deleteMcpServer'>>;
      toggleMcpServer(
        params: Params<'resources.toggleMcpServer'>,
      ): Promise<Output<'resources.toggleMcpServer'>>;
      /** 批准单个服务器启动；绑定当前配置摘要，配置改动后需重新批准。 */
      approveMcpServer(
        params: Params<'resources.approveMcpServer'>,
      ): Promise<Output<'resources.approveMcpServer'>>;
      /** 撤销批准；下一次启动会重新请求确认。 */
      revokeMcpServer(
        params: Params<'resources.revokeMcpServer'>,
      ): Promise<Output<'resources.revokeMcpServer'>>;
      /** 扫描外部工具的 MCP 声明；只返回脱敏投影，不返回配置正文。 */
      inspectMcpImport(
        params: Params<'resources.inspectMcpImport'>,
      ): Promise<Output<'resources.inspectMcpImport'>>;
      /** 执行 MCP 导入；冲突默认跳过，`overwrite` 才替换。 */
      importMcp(params: Params<'resources.importMcp'>): Promise<Output<'resources.importMcp'>>;
      readSkills(workspaceId: string): Promise<Output<'resources.readSkills'>>;
      setSkillsEnabled(
        params: Params<'resources.setSkillsEnabled'>,
      ): Promise<Output<'resources.setSkillsEnabled'>>;
      setSkillDisabled(
        params: Params<'resources.setSkillDisabled'>,
      ): Promise<Output<'resources.setSkillDisabled'>>;
      /** 扫描外部 Harness 的可导入技能；打开导入抽屉或切换目标作用域时调用。 */
      inspectSkills(
        workspaceId: string,
        scope?: 'global' | 'project',
      ): Promise<Output<'resources.inspectSkills'>>;
      /** 执行导入；项目作用域在未信任项目上由 host 直接拒绝。 */
      importSkills(
        params: Params<'resources.importSkills'>,
      ): Promise<Output<'resources.importSkills'>>;
      /** 远程安装技能；来源仅限 github: 与 codeload.github.com HTTPS tar.gz。 */
      installRemoteSkill(
        params: Params<'resources.installRemoteSkill'>,
      ): Promise<Output<'resources.installRemoteSkill'>>;
      /** 按 v2 溯源更新远程技能；只影响带 `.imported-from.json` 的目录。 */
      updateRemoteSkill(
        params: Params<'resources.updateRemoteSkill'>,
      ): Promise<Output<'resources.updateRemoteSkill'>>;
      /** 卸载远程安装技能；手工与内置技能拒绝通过该入口删除。 */
      uninstallRemoteSkill(
        params: Params<'resources.uninstallRemoteSkill'>,
      ): Promise<Output<'resources.uninstallRemoteSkill'>>;
      /** 读取 4 层声明式插件包快照（含信任摘要与已剥离可执行字段诊断）。 */
      readPlugins(workspaceId: string): Promise<Output<'resources.readPlugins'>>;
      /** 切换插件包全局启停开关（持久化于 ~/.kapibala/settings.json）。 */
      togglePlugin(
        params: Params<'resources.togglePlugin'>,
      ): Promise<Output<'resources.togglePlugin'>>;
      /** 显式批准项目级声明式插件包当前内容 SHA-256 摘要。 */
      approveProjectPlugin(
        params: Params<'resources.approveProjectPlugin'>,
      ): Promise<Output<'resources.approveProjectPlugin'>>;
      /** 读取四层声明式自定义代理目录与诊断（不返回正文与绝对路径）。 */
      readAgents(workspaceId: string): Promise<Output<'resources.readAgents'>>;
      /** 查看单个代理元数据与受控正文预览。 */
      inspectAgent(
        params: Params<'resources.inspectAgent'>,
      ): Promise<Output<'resources.inspectAgent'>>;
      /** 预览跨生态代理导入候选；来源以摘要标识。 */
      scanAgentImports(
        params: Params<'resources.scanAgentImports'>,
      ): Promise<Output<'resources.scanAgentImports'>>;
      /** 执行跨生态代理导入到自有 `.kapibala/agents`。 */
      importAgents(
        params: Params<'resources.importAgents'>,
      ): Promise<Output<'resources.importAgents'>>;
    };
    memory: {
      /** 读取项目 `MEMORY.md` 水位与主题笔记清单；宿主按 workspaceId 解析项目身份。 */
      state(workspaceId: string, sessionId?: string): Promise<Output<'memory.state'>>;
      /** 写入或删除单个记忆文件；正文上限 128 KiB，删除必须显式标记。 */
      write(params: Params<'memory.write'>): Promise<Output<'memory.write'>>;
      /** 读取单个主题笔记正文，供编辑前回填；路径越界由宿主拒绝。 */
      read(params: Params<'memory.read'>): Promise<Output<'memory.read'>>;
    };
    insights: {
      /** 读取 7/30 天洞察快照；`days` 缺省 7，非法值由宿主契约拒绝。 */
      snapshot(
        workspaceId: string,
        days?: number,
        sessionId?: string,
      ): Promise<Output<'insights.snapshot'>>;
      /** 删除派生索引并完整重建近 90 天统计。 */
      rebuild(workspaceId: string, sessionId?: string): Promise<Output<'insights.rebuild'>>;
    };
    session: {
      runtimeSubscribe(subscriptionId: string): Promise<Output<'session.runtimeSubscribe'>>;
      runtimeUnsubscribe(subscriptionId: string): Promise<void>;
      inspect(params: Params<'session.inspect'>): Promise<Output<'session.inspect'>>;
      list(workspaceId: string, page?: number, query?: string): Promise<Output<'session.list'>>;
      /** 已归档会话单独分页读取；不混进活跃列表，避免归档项挤占侧栏页码。 */
      archived(workspaceId: string, page?: number): Promise<Output<'session.archived'>>;
      /** 只读预览已归档会话正文与工具调用摘要，不改变归档状态。 */
      readArchived(params: Params<'session.readArchived'>): Promise<Output<'session.readArchived'>>;
      create(
        workspaceIdOrParams: string | Params<'session.create'>,
        profileId?: string,
      ): Promise<Output<'session.create'>>;
      open(params: Params<'session.open'>): Promise<Output<'session.open'>>;
      close(params: Params<'session.close'>): Promise<void>;
      archive(params: Params<'session.archive'>): Promise<void>;
      restore(params: Params<'session.restore'>): Promise<void>;
      /** 永久删除会话历史；运行中的会话由 Host 拒绝，页面必须先停止任务。 */
      delete(params: Params<'session.delete'>): Promise<void>;
      configure(params: Params<'session.configure'>): Promise<Output<'session.configure'>>;
      /** 重命名只写标题记录；已打开与未打开的会话都可用，不要求先停止任务。 */
      rename(params: Params<'session.rename'>): Promise<void>;
      /** 置顶只改列表次序，可随时切换。 */
      pin(params: Params<'session.pin'>): Promise<void>;
      /** 会话看板只读聚合；面板与摘要 chip 消费同一份结果。 */
      evidence(params: Params<'session.evidence'>): Promise<Output<'session.evidence'>>;
      /** 按需采样当前本地或外部会话的 8 维上下文构成、工具定义体积与编队账本。 */
      contextInspect(
        params: Params<'session.contextInspect'>,
      ): Promise<Output<'session.contextInspect'>>;
      /** 在当前分支或指定记录处分叉并自动生成前序背景摘要。 */
      branchWithSummary(
        params: Params<'session.branchWithSummary'>,
      ): Promise<Output<'session.branchWithSummary'>>;
      /** 提交或跳过 `ask_question` 结构化交互澄清卡答案。 */
      answerQuestion(
        params: Params<'session.answerQuestion'>,
      ): Promise<Output<'session.answerQuestion'>>;
    };
    run: {
      start(params: Params<'run.start'>): Promise<RunReceipt>;
      regenerate(params: Params<'run.regenerate'>): Promise<RunReceipt>;
      cancel(params: Params<'run.cancel'>): Promise<RunReceipt>;
      status(params: Params<'run.status'>): Promise<RunReceipt | null>;
      swarm(params: Params<'run.swarm'>): Promise<Output<'run.swarm'>>;
      command(params: Params<'run.command'>): Promise<Output<'run.command'>>;
      commandList(): Promise<Output<'run.commandList'>>;
      /** 会话技能目录（`/` 补全技能组）；未打开会话时由页面不发请求。 */
      skillCatalog(params: Params<'run.skillCatalog'>): Promise<Output<'run.skillCatalog'>>;
    };
    approval: { reply(params: Params<'approval.reply'>): Promise<void> };
    reference: {
      candidates(params: Params<'reference.candidates'>): Promise<Output<'reference.candidates'>>;
      search(params: Params<'reference.search'>): Promise<Output<'reference.search'>>;
      read(params: Params<'reference.read'>): Promise<Output<'reference.read'>>;
      readFile(params: Params<'reference.readFile'>): Promise<Output<'reference.readFile'>>;
      resolveFiles(
        params: Params<'reference.resolveFiles'>,
      ): Promise<Output<'reference.resolveFiles'>>;
      resolveDroppedFiles(
        workspaceId: string,
        files: readonly File[],
      ): Promise<Output<'reference.resolveFiles'>>;
    };
    checkpoint: {
      list(params: Params<'checkpoint.list'>): Promise<Output<'checkpoint.list'>>;
      diff(params: Params<'checkpoint.diff'>): Promise<Output<'checkpoint.diff'>>;
      restore(params: Params<'checkpoint.restore'>): Promise<Output<'checkpoint.restore'>>;
    };
    worktree: {
      list(workspaceIdOrParams: string | Params<'worktree.list'>): Promise<Output<'worktree.list'>>;
      checkout(params: Params<'worktree.checkout'>): Promise<Output<'worktree.checkout'>>;
      create(params: Params<'worktree.create'>): Promise<Output<'worktree.create'>>;
      status(params: Params<'worktree.status'>): Promise<Output<'worktree.status'>>;
      diff(params: Params<'worktree.diff'>): Promise<Output<'worktree.diff'>>;
      previewMerge(
        params: Params<'worktree.previewMerge'>,
      ): Promise<Output<'worktree.previewMerge'>>;
      applyMerge(params: Params<'worktree.applyMerge'>): Promise<Output<'worktree.applyMerge'>>;
      remove(params: Params<'worktree.remove'>): Promise<Output<'worktree.remove'>>;
    };
    terminal: {
      listShells(workspaceId: string): Promise<Output<'terminal.listShells'>>;
      ensure(params: Params<'terminal.ensure'>): Promise<Output<'terminal.ensure'>>;
      create(params: Params<'terminal.create'>): Promise<Output<'terminal.create'>>;
      write(params: Params<'terminal.write'>): Promise<void>;
      resize(params: Params<'terminal.resize'>): Promise<void>;
      clear(params: Params<'terminal.clear'>): Promise<void>;
      close(params: Params<'terminal.close'>): Promise<Output<'terminal.close'>>;
    };
    interaction: { reply(params: Params<'interaction.reply'>): Promise<void> };
    presentation: {
      subscribe(params: Params<'presentation.subscribe'>): Promise<void>;
      unsubscribe(params: Params<'presentation.unsubscribe'>): Promise<void>;
      resync(params: Params<'presentation.resync'>): Promise<void>;
      installed(params: Params<'presentation.installed'>): Promise<void>;
    };
    external: {
      harnesses(workspaceId?: string): Promise<Output<'external.harnesses'>>;
      saveHarness(params: Params<'external.saveHarness'>): Promise<Output<'external.saveHarness'>>;
      resetHarness(id: string): Promise<Output<'external.resetHarness'>>;
      toggleHarness(
        params: Params<'external.toggleHarness'>,
      ): Promise<Output<'external.toggleHarness'>>;
      deleteHarness(id: string): Promise<Output<'external.deleteHarness'>>;
      testHarness(params: Params<'external.testHarness'>): Promise<Output<'external.testHarness'>>;
      /** 查询当前配置的账户，仅返回有界额度字段和安全状态。 */
      quota(params: Params<'external.quota'>): Promise<Output<'external.quota'>>;
      list(workspaceId: string): Promise<Output<'external.list'>>;
      open(params: Params<'external.open'>): Promise<Output<'external.open'>>;
      snapshot(params: Params<'external.snapshot'>): Promise<Output<'external.snapshot'>>;
      subscribe(params: Params<'external.subscribe'>): Promise<Output<'external.subscribe'>>;
      unsubscribe(subscriptionId: string): Promise<void>;
      prompt(params: Params<'external.prompt'>): Promise<Output<'external.prompt'>>;
      setConfig(params: Params<'external.setConfig'>): Promise<Output<'external.setConfig'>>;
      approve(params: Params<'external.approve'>): Promise<void>;
      cancel(params: Params<'external.cancel'>): Promise<void>;
      close(params: Params<'external.close'>): Promise<void>;
      archive(params: Params<'external.archive'>): Promise<Output<'external.archive'>>;
      unarchive(params: Params<'external.unarchive'>): Promise<Output<'external.unarchive'>>;
      archived(workspaceId: string): Promise<Output<'external.archived'>>;
      delete(params: Params<'external.delete'>): Promise<Output<'external.delete'>>;
      rename(params: Params<'external.rename'>): Promise<Output<'external.rename'>>;
    };
    diagnostics: {
      queryLogs(filter?: Params<'diagnostics.queryLogs'>): Promise<Output<'diagnostics.queryLogs'>>;
      getLogStats(): Promise<Output<'diagnostics.getLogStats'>>;
      openLogsDir(): Promise<Output<'diagnostics.openLogsDir'>>;
      exportBundle(): Promise<Output<'diagnostics.exportBundle'>>;
      reportClientError(params: Params<'diagnostics.reportClientError'>): Promise<void>;
    };
    permissions?: {
      list(params?: Params<'permissions.list'>): Promise<Output<'permissions.list'>>;
      upsert(params: Params<'permissions.upsert'>): Promise<Output<'permissions.upsert'>>;
      remove(params: Params<'permissions.remove'>): Promise<Output<'permissions.remove'>>;
      approveProject(
        params: Params<'permissions.approveProject'>,
      ): Promise<Output<'permissions.approveProject'>>;
    };
    hooks?: {
      list(params?: Params<'hooks.list'>): Promise<Output<'hooks.list'>>;
      toggle(params: Params<'hooks.toggle'>): Promise<Output<'hooks.toggle'>>;
      approveProject(
        params: Params<'hooks.approveProject'>,
      ): Promise<Output<'hooks.approveProject'>>;
    };
    media?: {
      stageBlob(params: Params<'media.stageBlob'>): Promise<Output<'media.stageBlob'>>;
      stageWorkspaceFile(
        params: Params<'media.stageWorkspaceFile'>,
      ): Promise<Output<'media.stageWorkspaceFile'>>;
      readBlobDataUrl(params: Params<'media.readBlobDataUrl'>): Promise<string | null>;
    };
    onEvent(listener: (event: Notification) => void | Promise<void>): () => void;
  };
export { encodedBytes } from './encoding.js';
const DATA_LANE_RE =
  /^(?:presentation\.(?:chunk|event)|session\.(?:runtime|inspection)Changed|external\.delta|terminal\.data)$/;
/** 每跳遵守同一业务分类；后台摘要和观察正文不能占用独立停止容量。 */
export function notificationLane(type: Notification['type']): 'data' | 'control' {
  return DATA_LANE_RE.test(type) ? 'data' : 'control';
}
