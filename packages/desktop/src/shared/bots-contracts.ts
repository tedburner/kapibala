import { z } from 'zod';
const id = z.string().min(1).max(256);
const name = z.string().trim().min(1).max(128);
const text = z.string().max(25000);
const revision = z.number().int().positive();
const owner = { botId: id };
const change = { operationId: id };
const owned = { ...owner, ...change };
const status = z.enum(['active', 'paused', 'archived']);
const maxMode = z.enum(['Plan', 'Approval', 'Auto']);
const edit = { name, soul: text.trim().min(1), maxMode };
const source = { ...owned, itemId: id, digest: id };
const action = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('read'), botId: id.optional() }),
  z.strictObject({
    type: z.literal('create'),
    ...change,
    ...edit,
    slug: name.regex(/^[a-z][a-z0-9-]{0,47}$/),
    baseAgentId: name.optional(),
  }),
  z.strictObject({ type: z.literal('edit'), ...owned, revision, ...edit }),
  z.strictObject({ type: z.literal('status'), ...owned, revision, status }),
  z.strictObject({
    type: z.literal('trigger'),
    ...owned,
    role: z.enum(['home', 'task', 'patrol']),
    prompt: text.trim().min(1),
  }),
  z.strictObject({ type: z.literal('dismiss'), ...source }),
  z.strictObject({ type: z.literal('draft'), ...source, boardId: id }),
  z.strictObject({ type: z.literal('draftAndStart'), ...source, boardId: id }),
  z.strictObject({ type: z.literal('claim'), ...owned, cardId: id, updatedAt: revision }),
  z.strictObject({
    type: z.literal('bindChannel'),
    ...owned,
    revision,
    channel: z.enum(['feishu', 'slack']),
    chatId: id,
    threadId: id.optional(),
    mode: z.enum(['readonly_qa', 'task_trigger']),
    allowNonOwnerReadonly: z.boolean().optional(),
  }),
  z.strictObject({ type: z.literal('unbindChannel'), ...owned, revision, bindingId: id }),
  z.strictObject({ type: z.literal('export'), ...owner }),
  z.strictObject({
    type: z.literal('import'),
    ...change,
    slug: name.regex(/^[a-z][a-z0-9-]{0,47}$/),
    templateJson: text.trim().min(2),
  }),
  z.strictObject({
    type: z.literal('proposal'),
    ...owned,
    proposalId: id,
    decision: z.enum(['apply', 'reject', 'revert']),
  }),
  z.strictObject({
    type: z.literal('schedule'),
    ...owned,
    name,
    prompt: text.trim().min(1),
    expression: id,
  }),
  z.strictObject({ type: z.literal('removeSchedule'), ...owned, taskId: id, revision }),
  z.strictObject({ type: z.literal('testSchedule'), ...owned, taskId: id }),
  z.strictObject({ type: z.literal('cancel'), ...owned, triggerId: id }),
]);
/** 本地工作台不接收绝对路径、任意方法名、触发来源或预先批准标记。 */
export const botParams = z.strictObject({ workspaceId: id, action });
const summary = { ...owner, name, status, profileRevision: revision };
const detail = z.strictObject({
  ...summary,
  soul: text,
  maxMode,
  slug: name,
  feed: z.array(z.strictObject({ runId: id, status: id, summary: text, updatedAt: revision })),
  inbox: z.array(
    z.strictObject({ itemId: id, title: id, summary: text, digest: id, count: revision }),
  ),
  proposals: z.array(
    z.strictObject({
      proposalId: id,
      proposedMarkdown: z.string(),
      rationale: z.string(),
      status: id,
    }),
  ),
  schedules: z.array(
    z.strictObject({
      id,
      name,
      expression: id,
      enabled: z.boolean(),
      revision,
      nextRunAt: revision.optional(),
    }),
  ),
  running: z.array(z.strictObject({ triggerId: id, status: id })),
  cards: z.array(z.strictObject({ id, title: z.string(), updatedAt: revision, column: id })),
  channels: z.array(
    z.strictObject({
      bindingId: id,
      channel: z.enum(['feishu', 'slack']),
      chatId: id,
      threadId: id.optional(),
      mode: z.enum(['readonly_qa', 'task_trigger']),
      allowNonOwnerReadonly: z.boolean(),
      enabled: z.boolean(),
    }),
  ),
});
/** 桌面仅消费当前项目的展示字段，正文和凭据不会进入通知。 */
export const botResult = z.strictObject({
  bots: z.array(z.strictObject(summary)),
  detail: detail.optional(),
  templates: z.array(z.strictObject({ slug: name, ...edit })),
  boards: z.array(z.strictObject({ id, name: z.string() })),
  result: z.strictObject({ status: id, text: z.string(), errorCode: id.optional() }).optional(),
  exportedJson: z.string().optional(),
});
