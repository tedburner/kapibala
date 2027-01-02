import { object } from './object-schema.js';
import type { InferWireSchema } from './results.js';
import type { WireSchema } from './schema.js';

const id = { type: 'string', minLength: 1, maxLength: 256 } as const;
const body = { type: 'string', maxLength: 256000 } as const;
const name = { ...id, maxLength: 128 } as const;
const count = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const flag = { type: 'boolean' } as const;
const oneOf = <const V extends readonly string[]>(...values: V) =>
  ({ type: 'string', enum: values }) as const;
const array = <const I extends WireSchema>(items: I, maxItems = 128) =>
  ({ type: 'array', items, maxItems }) as const;
const names = array(name);
const empty = object({});
const owner = { botId: id };
const op = { operationId: id };
const write = { ...op, ...owner };
const revision = { ...write, revision: count };
const status = oneOf('active', 'paused', 'archived');
const fields = {
  name,
  soul: { ...body, minLength: 1, maxLength: 25000 },
  description: { ...body, maxLength: 1024 },
  effort: oneOf('low', 'medium', 'high'),
  skillIds: names,
  allowedTools: names,
  deniedTools: names,
  maxMode: oneOf('Plan', 'Approval', 'Auto'),
  dailyBudget: object({
    amount: { type: 'number', minimum: 0.000001 },
    currency: oneOf('USD', 'CNY'),
    onUnknownPrice: oneOf('block', 'warn_only'),
  }),
};
const local = { ...fields, allowedProjectKeys: array(id), baseAgentId: name, modelProfileId: name };
const optional = [
  'description',
  'effort',
  'skillIds',
  'allowedTools',
  'deniedTools',
  'maxMode',
  'dailyBudget',
] as const;
const extras = [...optional, 'allowedProjectKeys', 'baseAgentId', 'modelProfileId'] as const;
const draft = object({ ...local, slug: name }, extras);
const patch = object(local, [...extras, 'name', 'soul']);
const template = object({ ...fields, schemaVersion: { type: 'integer', enum: [1] } }, optional);
const summary = { ...owner, slug: name, name, status, profileRevision: count, memoryEpoch: count };
const profile = object(
  { ...local, ...summary, homeSessionId: id, createdAt: count, updatedAt: count },
  [...extras, 'homeSessionId'],
);
const task = {
  name,
  projectKey: id,
  prompt: { ...body, minLength: 1 },
  expression: id,
  enabled: flag,
};
const item = { ...write, itemId: id, contentDigest: id };
const project = { projectKey: id };
const boardOp = { ...op, ...project };
const binding = { ...boardOp, ...owner, cardId: id, updatedAt: count };
const trigger = { ...write, prompt: task.prompt };
const manual = {
  anyOf: [
    object({ ...trigger, action: oneOf('home') }),
    object({ ...trigger, ...project, action: oneOf('task', 'patrol') }),
    object({ ...write, action: oneOf('cron_test'), taskId: id }),
  ],
} as const;
const bot = object(owner);
const proposal = { ...write, proposalId: id };
const page = { offset: count, limit: { ...count, minimum: 1, maximum: 100 } };
const ownedPage = object({ ...owner, ...page }, ['offset', 'limit']);
/** 本机方法只接收用户意图。触发主体、归属、物理根、费用与提议来源全部由宿主核实。 */
export const botRequests = {
  'bots/list': object(page, ['offset', 'limit']),
  'bots/get': bot,
  'bots/create': object({ ...op, draft }),
  'bots/update': object({ ...revision, patch }),
  'bots/setStatus': object({ ...revision, status }),
  'bots/templates': empty,
  'bots/importPreview': object({ template }),
  'bots/import': object({ ...op, slug: name, template }),
  'bots/export': bot,
  'bots/homeSession': bot,
  'bots/homeFeed': ownedPage,
  'bots/trigger': manual,
  'bots/triggers/list': ownedPage,
  'bots/triggers/cancel': object({ ...write, triggerId: id }),
  'bots/schedules/list': ownedPage,
  'bots/schedules/save': object(
    { ...write, draft: object(task), current: object({ id, revision: count }) },
    ['current'],
  ),
  'bots/schedules/remove': object({ ...revision, taskId: id }),
  'bots/channels/bind': object(
    {
      ...revision,
      channel: oneOf('feishu', 'slack'),
      chatId: id,
      threadId: id,
      targetProjectKey: id,
      mode: oneOf('readonly_qa', 'task_trigger'),
      allowNonOwnerReadonly: flag,
    },
    ['threadId', 'allowNonOwnerReadonly'],
  ),
  'bots/channels/unbind': object({ ...revision, bindingId: id }),
  'bots/inbox/list': ownedPage,
  'bots/inbox/dismiss': object(item),
  'bots/inbox/acceptToBoard': object({ ...item, boardId: id, action: oneOf('draft', 'start') }),
  'bots/memory/list': object({ ...owner, ...project }, ['projectKey']),
  'bots/memory/proposals': ownedPage,
  'bots/memory/resolveProposal': object(
    { ...proposal, decision: oneOf('apply', 'reject'), edited: body },
    ['edited'],
  ),
  'bots/memory/revert': object(proposal),
  'boards/get': object(project),
  'boards/importPreview': object(project),
  'boards/import': object({ ...boardOp, digest: id }),
  'boards/rebind': object(binding),
  'boards/claim': object(binding),
} as const satisfies Record<string, WireSchema>;
const paged = <const I extends WireSchema>(schema: I) =>
  object({ items: array(schema, 100), more: flag });
const receipt = object(
  {
    triggerId: id,
    sourceKind: oneOf('manual', 'cron', 'board', 'channel'),
    status: oneOf('queued', 'running', 'cancelled', 'failed', 'succeeded', 'interrupted'),
    profileRevision: count,
    receivedAt: count,
    updatedAt: count,
    runId: id,
    sessionId: id,
    cancelRequested: flag,
    text: body,
    errorCode: id,
  },
  ['runId', 'sessionId', 'cancelRequested', 'text', 'errorCode'],
);
const schedule = object({ ...task, id, revision: count, nextRunAt: count, suspendedByBot: flag }, [
  'nextRunAt',
]);
const inbox = object(
  {
    itemId: id,
    projectKey: id,
    contentDigest: id,
    kind: oneOf('patrol_suggestion', 'needs_attention'),
    title: id,
    summary: body,
    status: oneOf('pending', 'accepted', 'dismissed', 'superseded'),
    observationCount: count,
    linkedCardId: id,
    updatedAt: count,
  },
  ['linkedCardId'],
);
const memory = object(
  {
    proposalId: id,
    projectKey: id,
    targetFile: id,
    proposedMarkdown: body,
    rationale: body,
    status: oneOf('pending', 'applied', 'rejected', 'reverted'),
    createdAt: count,
  },
  ['projectKey'],
);
const card = object(
  {
    id,
    title: body,
    updatedAt: count,
    column: oneOf('todo', 'doing', 'review', 'done'),
    bindingState: oneOf('unbound_bot', 'unbound_team'),
    assigneeLabel: body,
    readiness: oneOf('draft', 'ready'),
  },
  ['bindingState', 'assigneeLabel'],
);
const ids = array(id, 5000);
/** 列表只含受控投影，不返回租约、暂存提示、备份、绝对路径或原生会话正文。 */
export const botResults = {
  'bots/list': paged(object(summary)),
  'bots/get': profile,
  'bots/create': profile,
  'bots/update': profile,
  'bots/setStatus': profile,
  'bots/templates': object({ items: array(draft) }),
  'bots/importPreview': template,
  'bots/import': profile,
  'bots/export': template,
  'bots/homeSession': object({ sessionId: id }, ['sessionId']),
  'bots/homeFeed': paged(
    object(
      { runId: id, sessionId: id, projectKey: id, status: id, summary: body, updatedAt: count },
      ['sessionId'],
    ),
  ),
  'bots/trigger': receipt,
  'bots/triggers/list': paged(receipt),
  'bots/triggers/cancel': receipt,
  'bots/schedules/list': paged(schedule),
  'bots/schedules/save': schedule,
  'bots/schedules/remove': object({ id }),
  'bots/channels/bind': object(
    {
      bindingId: id,
      channel: oneOf('feishu', 'slack'),
      chatId: id,
      threadId: id,
      targetProjectKey: id,
      mode: oneOf('readonly_qa', 'task_trigger'),
      allowNonOwnerReadonly: flag,
      bindingRevision: count,
      enabled: flag,
    },
    ['threadId'],
  ),
  'bots/channels/unbind': object({ bindingId: id }),
  'bots/inbox/list': paged(inbox),
  'bots/inbox/dismiss': object({ itemId: id }),
  'bots/inbox/acceptToBoard': object({ cardId: id, triggerId: id }, ['triggerId']),
  'bots/memory/list': object({ markdown: body }),
  'bots/memory/proposals': paged(memory),
  'bots/memory/resolveProposal': object({ proposalId: id }),
  'bots/memory/revert': object({ proposalId: id }),
  'boards/get': object({ items: array(object({ id, name: body, cards: array(card, 500) }), 100) }),
  'boards/importPreview': object({ digest: id, added: ids, updated: ids, conflicts: ids }),
  'boards/import': object({ added: count, updated: count }),
  'boards/rebind': object({ cardId: id, updatedAt: count }),
  'boards/claim': receipt,
} as const satisfies Record<keyof typeof botRequests, WireSchema>;
/** 入参从同一份严格 Schema 推导，独立于宿主的 Node 类型。 */
export type BotRequests = {
  [M in keyof typeof botRequests]: InferWireSchema<(typeof botRequests)[M]>;
};
/** 只允许客户端消费声明过的结果。 */
export type BotResults = {
  [M in keyof typeof botResults]: InferWireSchema<(typeof botResults)[M]>;
};
/** 每个方法固定一个结果，不能从客户端参数切换权限或结果形状。 */
export const botSelectors = Object.fromEntries(
  Object.keys(botResults).map((method) => [method, () => method]),
) as { [K in keyof BotResults]: () => K };
