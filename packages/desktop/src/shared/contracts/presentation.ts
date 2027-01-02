import { z } from 'zod';
import {
  artifact,
  block,
  diffSummary,
  error,
  id,
  identity,
  message,
  mode,
  notice,
  questionItemSchema,
  result,
  retryStatus,
  role,
  session,
  text,
  todoItem,
  todos,
  tool,
  turnMeta,
  usage,
} from './primitives.js';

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
export const worktreeSummary = WorktreeSummarySchema;
export const worktreeCreateOption = z
  .object({
    enabled: z.boolean().optional(),
    branch: z.string().min(1).max(256).optional(),
    baseRef: z.string().min(1).max(256).optional(),
  })
  .strict();
export const checkpointItem = z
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
export const fileDiffItem = z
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
export const worktreeChangedFile = z
  .object({
    path: text,
    status: z.enum(['added', 'modified', 'deleted', 'renamed']),
    oldPath: text.optional(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    binary: z.boolean(),
  })
  .strict();
export const worktreeStatus = z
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
export const mergePreview = z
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
export const change = z.discriminatedUnion('type', [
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
export const runReceipt = z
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
export const subagentOrigin = z
  .object({
    agentId: id,
    role: id,
    description: text,
    childSessionId: id.optional(),
    parentSessionId: id,
  })
  .strict();
export const permissionRuleScopeSchema = z.enum(['session', 'project', 'global']);
export const permissionRuleEffectSchema = z.enum(['allow', 'deny']);
export const permissionRiskClassSchema = z.enum([
  'read',
  'workspace-write',
  'vcs-write',
  'network',
  'destructive',
  'escape',
  'unknown',
]);
export const suggestedPermissionRuleSchema = z
  .object({
    action: id,
    resource: z.string().min(1).max(512),
    maxClass: permissionRiskClassSchema,
  })
  .strict();
export const approvalImpactSchema = z
  .object({
    writes: z.array(z.string().max(1024)).max(64),
    network: z.boolean(),
  })
  .strict();
export const approvalBatchItemSchema = z
  .object({
    id,
    toolName: id,
    summary: z.string().max(1_024),
    impact: approvalImpactSchema,
  })
  .strict();
export const permissionRuleSchema = z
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
export const permissionRuleInputSchema = z
  .object({
    id: id.optional(),
    action: id,
    resource: z.string().min(1).max(512),
    effect: permissionRuleEffectSchema,
    maxClass: permissionRiskClassSchema,
    note: z.string().max(512).optional(),
  })
  .strict();
export const permissionProjectStatusSchema = z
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
export const permissionRulesSnapshotSchema = z
  .object({
    globalRules: z.array(permissionRuleSchema),
    projectRules: z.array(permissionRuleSchema),
    sessionRules: z.array(permissionRuleSchema),
    projectStatus: permissionProjectStatusSchema,
  })
  .strict();
export const hookEventSchema = z.enum(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']);
export const hookScopeSchema = z.enum(['global', 'project']);
export const hookEntrySchema = z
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
export const hooksProjectStatusSchema = z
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
export const hooksSnapshotSchema = z
  .object({
    globalHooks: z.array(hookEntrySchema),
    projectHooks: z.array(hookEntrySchema),
    projectStatus: hooksProjectStatusSchema,
  })
  .strict();
export const approval = session.extend({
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
export const opened = session.extend({
  conversationId: id,
  configuration: z.object({ profileId: id, role, mode }).strict(),
  worktree: worktreeSummary.optional(),
});
export const sessionDelegation = z
  .object({
    parentSessionId: id,
    parentTitle: text.optional(),
    taskName: text,
  })
  .strict();
export const history = z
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
export const historyList = z
  .object({
    items: z.array(history).max(100),
    page: z.number().int(),
    pages: z.number().int(),
    total: z.number().int(),
  })
  .strict();
/** 归档/删除只按会话身份定位，不接受页面自带的文件路径或桶键。 */
export const conversation = z.object({ workspaceId: id, conversationId: id }).strict();

/** 会话看板：缺失事实用 null 显式表达，渲染层据此显示「未记录」而不是 0。 */
export const evidenceChange = z
  .object({
    path: text,
    callId: text,
    status: z.enum(['recorded', 'truncated', 'missing']),
    additions: z.number().int().nonnegative().nullable(),
    deletions: z.number().int().nonnegative().nullable(),
  })
  .strict();
export const evidenceReference = z
  .object({
    sessionId: text,
    recordId: text,
    role: z.enum(['user', 'assistant', 'branch_summary']),
    timestamp: z.number().int().nonnegative(),
    title: text.nullable(),
  })
  .strict();
export const evidenceMcp = z
  .object({
    server: text,
    calls: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  })
  .strict();
export const evidenceDelegation = z
  .object({
    sessionId: text,
    title: text,
    taskName: text,
    state: z.enum(['running', 'ended', 'finished', 'idle', 'archived']),
    summary: text.nullable(),
    lastActivityAt: z.number().int().nonnegative(),
  })
  .strict();
export const evidence = z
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
