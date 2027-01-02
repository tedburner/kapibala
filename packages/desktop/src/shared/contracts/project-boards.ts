import { z } from 'zod';
const id = z.string().min(1).max(256);
const cardId = { cardId: id };
const plan = z
  .object({ requestId: z.uuid(), title: z.string(), summary: z.string(), planMarkdown: z.string() })
  .strict();
const action = z.discriminatedUnion('type', [
  z.object({ type: z.literal('read') }).strict(),
  z.object({ type: z.literal('rebuild') }).strict(),
  z.object({ type: z.literal('stats') }).strict(),
  z.object({ type: z.literal('createBoard'), worktree: z.boolean() }).strict(),
  z
    .object({
      type: z.literal('settings'),
      autoClaim: z.boolean().optional(),
      parallel: z.number().int().min(1).max(10).optional(),
      defaultWorktree: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('create'),
      title: z.string().trim().min(1).max(512),
      body: z.string().max(32000),
      dispatchNow: z.boolean(),
    })
    .strict(),
  z.object({ type: z.literal('ready'), ...cardId, readiness: z.enum(['draft', 'ready']) }).strict(),
  z.object({ type: z.literal('claim'), ...cardId }).strict(),
  z.object({ type: z.literal('accept'), ...cardId }).strict(),
  z.object({ type: z.literal('reject'), ...cardId, feedback: z.string().max(8000) }).strict(),
  z
    .object({
      type: z.literal('review'),
      requestId: z.uuid(),
      decision: z.enum(['approve', 'revise', 'cancel']),
      feedback: z.string().max(8000).optional(),
      revisedPlan: z.string().max(64000).optional(),
    })
    .strict(),
]);
/** 只允许传工作区身份和有限动作，根目录、卡片所属会话及审批来源由宿主复核。 */
export const projectRequest = z
  .object({ workspaceId: id, sessionId: id.optional(), action })
  .strict();
const card = z
  .object({
    id,
    title: z.string(),
    body: z.string(),
    column: z.enum(['todo', 'doing', 'review', 'done']),
    readiness: z.enum(['draft', 'ready']),
    priority: z.enum(['low', 'medium', 'high']),
    runStatus: z.enum(['idle', 'dispatched', 'running', 'waiting', 'failed']),
    needsYou: z.boolean(),
    sessionId: id.optional(),
    swarmRunId: id.optional(),
    lastReply: z.string().optional(),
    error: z.string().optional(),
    blockedByCount: z.number(),
  })
  .strict();
/** 工作台投影不携带本机绝对路径、凭据或完整工具消息。 */
export const projectView = z
  .object({
    capabilities: z.array(
      z.enum(['boards', 'plan_mode', 'lsp_query', 'sqlite_memory_index', 'text']),
    ),
    mode: z.enum(['Approval', 'Auto', 'FullAccess', 'Plan']).optional(),
    plan: plan.optional(),
    board: z
      .object({
        boardName: z.string(),
        autoClaim: z.boolean(),
        parallel: z.number(),
        defaultWorktree: z.boolean(),
        availableWipSlots: z.number(),
        cards: z.array(card),
      })
      .strict()
      .optional(),
    memory: z
      .object({
        available: z.boolean(),
        sessionCount: z.number(),
        turnCount: z.number(),
        noteCount: z.number(),
      })
      .strict()
      .optional(),
    diagnostics: z
      .object({
        errorCount: z.number(),
        warningCount: z.number(),
        items: z.array(
          z
            .object({
              file: z.string(),
              message: z.string(),
              line: z.number(),
              column: z.number(),
              severity: z.enum(['error', 'warning', 'info', 'hint']),
            })
            .strict(),
        ),
      })
      .strict(),
  })
  .strict();
/** 推送仅使展示失效，重新读取时再次校验工作区信任。 */
export const projectChanged = z
  .object({ type: z.literal('project.changed'), workspaceId: id })
  .strict();
