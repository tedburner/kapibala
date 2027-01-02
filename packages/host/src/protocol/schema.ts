/** 支持的 JSON Schema 子集；纯数据，可供外部客户端生成文档和边界校验。 */
export interface WireSchema {
  type?: 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean' | 'null';
  anyOf?: readonly WireSchema[];
  properties?: Readonly<Record<string, WireSchema>>;
  required?: readonly string[];
  additionalProperties?: false | WireSchema;
  items?: WireSchema;
  enum?: readonly (string | number | boolean | null)[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  maxItems?: number;
}

import { botRequests } from './bots.js';
import { V019_REQUEST_SCHEMAS } from './schema-automation.js';
import { V0116_REQUEST_SCHEMAS } from './schema-collab.js';

const string = { type: 'string', minLength: 1, maxLength: 1_048_576 } as const;
const id = { ...string, maxLength: 256 } as const;
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const boolean = { type: 'boolean' } as const;
const enumeration = <const Values extends readonly string[]>(...values: Values) => ({
  type: 'string' as const,
  enum: values,
});
import { object } from './object-schema.js';
import { swarmRequests } from './swarm.js';
const waterMark = { anyOf: [{ ...integer, minimum: 1 }, { type: 'null' }] } as const;
const control = { sessionId: id, streamEpoch: id, controlEpoch: id };
const empty = object({});
const capabilities = { type: 'array', items: id, maxItems: 64 } as const;
const token = { ...id, maxLength: 512 } as const;

/**
 * 初始化参数只接受整数代际报价。
 *
 * v0.1.3 的 `{major,minMinor,maxMinor}` 形状已从白名单移除：旧客户端会在参数校验阶段得到
 * `INVALID_PARAMS`（明确失败、连接不再继续），不再保留“放行到协商层再拒绝”的兼容分支。
 */
const initialize = object({ protocolVersion: integer, clientName: id, capabilities, token }, [
  'token',
]);

const optionalCommand = { type: 'string', maxLength: 4_096 } as const;
const argItem = { type: 'string', maxLength: 16_384 } as const;
const argArray = { type: 'array', items: argItem, maxItems: 128 } as const;
const envFromArray = { type: 'array', items: id, maxItems: 64 } as const;
const subagentOrigin = object(
  {
    agentId: id,
    role: id,
    description: string,
    childSessionId: id,
    parentSessionId: id,
  },
  ['childSessionId'],
);
const referenceSelectionItem = object({ sessionId: id, recordId: id, branchId: id }, [
  'recordId',
  'branchId',
]);
const referenceSelections = {
  type: 'array',
  items: referenceSelectionItem,
  maxItems: 8,
} as const;
const imageMediaType = enumeration('image/png', 'image/jpeg', 'image/gif', 'image/webp');
const imageAttachmentItem = object(
  {
    blobSha256: { type: 'string', minLength: 64, maxLength: 64 },
    mediaType: imageMediaType,
    byteLength: { ...integer, minimum: 1, maximum: 10_485_760 },
    width: { ...integer, minimum: 1, maximum: 65_535 },
    height: { ...integer, minimum: 1, maximum: 65_535 },
    name: { type: 'string', maxLength: 256 },
    sourcePath: { type: 'string', maxLength: 1_024 },
  },
  ['width', 'height', 'name', 'sourcePath'],
);
const imageAttachments = {
  type: 'array',
  items: imageAttachmentItem,
  maxItems: 5,
} as const;
const referenceRecordIds = { type: 'array', items: id, maxItems: 8 } as const;
const checkpointOrdinal = {
  type: 'integer',
  minimum: -1,
  maximum: Number.MAX_SAFE_INTEGER,
} as const;
const worktreeOption = object({ enabled: boolean, branch: id, baseRef: id }, ['branch', 'baseRef']);
const questionOptionSchema = object(
  {
    label: { type: 'string', minLength: 1, maxLength: 256 },
    description: { type: 'string', maxLength: 1_024 },
  },
  ['description'],
);
const questionItemSchema = object(
  {
    id,
    header: { type: 'string', maxLength: 128 },
    question: { type: 'string', minLength: 1, maxLength: 2_048 },
    multiSelect: boolean,
    options: { type: 'array', items: questionOptionSchema, maxItems: 8 },
  },
  ['header', 'multiSelect'],
);
const questionAnswerSchema = object(
  {
    selectedLabels: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 256 },
      maxItems: 16,
    },
    customText: { type: 'string', maxLength: 4_096 },
  },
  ['customText'],
);
const permissionScope = enumeration('session', 'project', 'global');
const permissionEffect = enumeration('allow', 'deny');
const permissionRiskClass = enumeration(
  'read',
  'workspace-write',
  'vcs-write',
  'network',
  'destructive',
  'escape',
  'unknown',
);
const suggestedPermissionRuleSchema = object({
  action: id,
  resource: { type: 'string', minLength: 1, maxLength: 512 },
  maxClass: permissionRiskClass,
});
const approvalImpactSchema = object({
  writes: { type: 'array', items: { type: 'string', maxLength: 1_024 }, maxItems: 64 },
  network: boolean,
});
const approvalBatchItemSchema = object({
  id,
  toolName: id,
  summary: { type: 'string', maxLength: 1_024 },
  impact: approvalImpactSchema,
});
const permissionRuleInputSchema = object(
  {
    id,
    action: id,
    resource: { type: 'string', minLength: 1, maxLength: 512 },
    effect: permissionEffect,
    maxClass: permissionRiskClass,
    note: { type: 'string', maxLength: 512 },
  },
  ['id', 'note'],
);
const questionResolutionSchema = object({
  status: enumeration('answered', 'skipped', 'unavailable'),
  answers: {
    type: 'object' as const,
    additionalProperties: questionAnswerSchema,
  },
});

/** 初始化和方法参数 Schema 为协议单一白名单；额外参数不作隐式忽略。 */
export const REQUEST_SCHEMAS = {
  ...V019_REQUEST_SCHEMAS,
  ...V0116_REQUEST_SCHEMAS,
  initialize,
  ping: empty,
  'session/list': object(
    { workspaceRoot: string, cursor: id, limit: { ...integer, minimum: 1, maximum: 50 } },
    ['cursor', 'limit'],
  ),
  'session/create': object({ workspaceRoot: string, worktree: worktreeOption }, ['worktree']),
  'session/open': object({ workspaceRoot: string, conversationId: id }),
  'session/attach': object(
    { sessionId: id, mode: enumeration('control', 'observe'), serverInstanceId: id },
    ['serverInstanceId'],
  ),
  'session/detach': object({ sessionId: id }),
  'session/close': object(control),
  'session/snapshot': object({ sessionId: id, cursor: id }, ['cursor']),
  'run/start': object(
    {
      ...control,
      clientOperationId: id,
      input: { type: 'string', maxLength: 1_048_576 },
      references: referenceSelections,
      attachments: imageAttachments,
    },
    ['references', 'attachments'],
  ),
  'media/stageBlob': object(
    {
      base64: { type: 'string', minLength: 1, maxLength: 1_048_576 },
      name: { type: 'string', maxLength: 256 },
      sourcePath: { type: 'string', maxLength: 1_024 },
      uploadId: id,
      chunkIndex: { ...integer, minimum: 0, maximum: 63 },
      totalChunks: { ...integer, minimum: 1, maximum: 64 },
    },
    ['name', 'sourcePath', 'uploadId', 'chunkIndex', 'totalChunks'],
  ),
  'media/readBlob': object(
    {
      blobSha256: { type: 'string', minLength: 64, maxLength: 64 },
      mediaType: imageMediaType,
      offset: integer,
      limit: { ...integer, minimum: 1, maximum: 524_288 },
    },
    ['offset', 'limit'],
  ),
  'session/setPermissionMode': object({
    ...control,
    permissionMode: enumeration('plan', 'default'),
  }),
  'boards/list': object(control),
  ...swarmRequests,
  ...botRequests,
  'lsp/diagnosticsGet': object(control),
  'memory/indexStats': object(control),
  'memory/indexRebuild': object(control),
  'run/steer': object({
    ...control,
    runId: id,
    messageId: id,
    input: { ...string, maxLength: 8192 },
  }),
  'gtd/stateGet': empty,
  'gtd/statePatch': object(
    { sessionId: id, settledAt: waterMark, viewedAt: waterMark, snoozeUntil: waterMark },
    ['settledAt', 'viewedAt', 'snoozeUntil'],
  ),
  'run/cancel': object({ ...control, runId: id }),
  'run/answerQuestion': object({
    ...control,
    requestId: id,
    resolution: questionResolutionSchema,
  }),
  'approval/request': object(
    {
      ...control,
      approvalId: id,
      runId: id,
      toolName: id,
      target: string,
      sessionAllowed: boolean,
      projectRuleAllowed: boolean,
      riskClass: permissionRiskClass,
      suggestedRule: suggestedPermissionRuleSchema,
      impact: approvalImpactSchema,
      batchItems: { type: 'array', items: approvalBatchItemSchema, maxItems: 32 },
      expiresAt: integer,
      subagentOrigin,
    },
    ['projectRuleAllowed', 'riskClass', 'suggestedRule', 'impact', 'batchItems', 'subagentOrigin'],
  ),
  'reference/candidates': object(
    {
      workspaceRoot: string,
      limit: { ...integer, minimum: 1, maximum: 100 },
      offset: integer,
      scope: enumeration('current', 'trusted'),
      excludeSessionId: id,
    },
    ['limit', 'offset', 'scope', 'excludeSessionId'],
  ),
  'reference/search': object(
    {
      workspaceRoot: string,
      query: { type: 'string', maxLength: 4_096 },
      limit: { ...integer, minimum: 1, maximum: 200 },
      offset: integer,
      scope: enumeration('current', 'trusted'),
      excludeSessionId: id,
    },
    ['limit', 'offset', 'scope', 'excludeSessionId'],
  ),
  'reference/read': object(
    {
      workspaceRoot: string,
      sessionId: id,
      recordIds: referenceRecordIds,
      branchId: id,
      limit: { ...integer, minimum: 1, maximum: 12 },
      sourceProjectKey: id,
      untilRecordId: id,
    },
    ['recordIds', 'branchId', 'limit', 'sourceProjectKey', 'untilRecordId'],
  ),
  'checkpoint/list': object({ sessionId: id, external: boolean }, ['external']),
  'checkpoint/diff': object(
    {
      sessionId: id,
      ordinal: integer,
      fromOrdinal: integer,
      toOrdinal: integer,
      includeLiveWorktree: boolean,
      external: boolean,
    },
    ['ordinal', 'fromOrdinal', 'toOrdinal', 'includeLiveWorktree', 'external'],
  ),
  'checkpoint/restore': object(
    {
      sessionId: id,
      targetOrdinal: checkpointOrdinal,
      force: boolean,
      external: boolean,
      streamEpoch: id,
      controlEpoch: id,
    },
    ['force', 'external', 'streamEpoch', 'controlEpoch'],
  ),
  'worktree/list': object({ workspaceRoot: string }),
  'worktree/create': object({ workspaceRoot: string, name: id, branch: id, baseRef: id }, [
    'name',
    'branch',
    'baseRef',
  ]),
  'worktree/status': object({ workspaceRoot: string, id }),
  'worktree/diff': object({ workspaceRoot: string, id }),
  'worktree/previewMerge': object({ workspaceRoot: string, id }),
  'worktree/applyMerge': object(
    {
      workspaceRoot: string,
      id,
      previewToken: id,
      commitMessage: { type: 'string', minLength: 1, maxLength: 4_096 },
    },
    ['commitMessage'],
  ),
  'worktree/remove': object({ workspaceRoot: string, id, force: boolean }, ['force']),
  'watch/list': object({ sessionId: id }),
  'watch/cancel': object({ ...control, watchId: id }),
  'evidence/read': object({ sessionId: id }),
  'context/inspect': object({ sessionId: id, external: boolean }, ['external']),
  'external/harnesses': empty,
  'external/harnessSave': object(
    {
      id,
      builtin: boolean,
      name: id,
      command: optionalCommand,
      args: argArray,
      envFrom: envFromArray,
      registryId: id,
      enabled: boolean,
    },
    ['name', 'command', 'args', 'envFrom', 'registryId', 'enabled'],
  ),
  'external/harnessReset': object({ id }),
  'external/harnessToggle': object({ id, enabled: boolean }),
  'external/harnessDelete': object({ id }),
  'external/harnessTest': object({ id, workspaceRoot: string }, ['workspaceRoot']),
  'external/list': object({ workspaceRoot: string }),
  'external/open': object(
    { workspaceRoot: string, harnessId: id, title: id, worktree: worktreeOption },
    ['title', 'worktree'],
  ),
  'external/attach': object({ sessionId: id }),
  'external/detach': object({ sessionId: id }),
  'external/snapshot': object({ sessionId: id }),
  'external/prompt': object({ sessionId: id, text: string }),
  'external/approve': object({ sessionId: id, approvalId: id, optionId: id, cancel: boolean }, [
    'optionId',
    'cancel',
  ]),
  'external/cancel': object({ sessionId: id }),
  'external/close': object({ sessionId: id }),
  'external/delete': object({ sessionId: id }),
  'logs/query': object(
    {
      channel: enumeration('all', 'operation', 'audit'),
      minLevel: enumeration('trace', 'debug', 'info', 'warn', 'error'),
      domain: id,
      sessionId: id,
      keyword: { type: 'string', minLength: 1, maxLength: 512 },
      limit: { ...integer, minimum: 1, maximum: 200 },
    },
    ['channel', 'minLevel', 'domain', 'sessionId', 'keyword', 'limit'],
  ),
  'logs/stats': empty,
  'permissions/list': object({ sessionId: id, workspaceRoot: string }, [
    'sessionId',
    'workspaceRoot',
  ]),
  'permissions/upsert': object(
    {
      scope: permissionScope,
      sessionId: id,
      streamEpoch: id,
      controlEpoch: id,
      workspaceRoot: string,
      rule: permissionRuleInputSchema,
    },
    ['sessionId', 'streamEpoch', 'controlEpoch', 'workspaceRoot'],
  ),
  'permissions/remove': object(
    {
      scope: permissionScope,
      sessionId: id,
      streamEpoch: id,
      controlEpoch: id,
      workspaceRoot: string,
      ruleId: id,
    },
    ['sessionId', 'streamEpoch', 'controlEpoch', 'workspaceRoot'],
  ),
  'permissions/approveProject': object(
    {
      sessionId: id,
      streamEpoch: id,
      controlEpoch: id,
      workspaceRoot: string,
      projectRoot: string,
      sha256: { type: 'string', minLength: 64, maxLength: 64 },
    },
    ['sessionId', 'streamEpoch', 'controlEpoch', 'workspaceRoot', 'projectRoot'],
  ),
  'hooks/list': object({ sessionId: id, workspaceRoot: string }, ['sessionId', 'workspaceRoot']),
  'hooks/toggle': object(
    {
      sessionId: id,
      streamEpoch: id,
      controlEpoch: id,
      workspaceRoot: string,
      hookId: id,
      enabled: boolean,
      scope: enumeration('global', 'project'),
    },
    ['sessionId', 'streamEpoch', 'controlEpoch', 'workspaceRoot', 'scope'],
  ),
  'hooks/approveProject': object(
    {
      sessionId: id,
      streamEpoch: id,
      controlEpoch: id,
      workspaceRoot: string,
      projectRoot: string,
      sha256: { type: 'string', minLength: 64, maxLength: 64 },
    },
    ['sessionId', 'streamEpoch', 'controlEpoch', 'workspaceRoot', 'projectRoot'],
  ),
  'plugins/list': object({ sessionId: id, workspaceRoot: string }, ['sessionId', 'workspaceRoot']),
  'plugins/toggle': object(
    {
      sessionId: id,
      streamEpoch: id,
      controlEpoch: id,
      workspaceRoot: string,
      pluginId: id,
      scope: enumeration('global', 'project'),
      enabled: boolean,
    },
    ['sessionId', 'streamEpoch', 'controlEpoch', 'workspaceRoot'],
  ),
  'plugins/approveProject': object(
    {
      sessionId: id,
      streamEpoch: id,
      controlEpoch: id,
      workspaceRoot: string,
      projectRoot: string,
      pluginId: id,
      sha256: { type: 'string', minLength: 64, maxLength: 64 },
    },
    ['sessionId', 'streamEpoch', 'controlEpoch', 'workspaceRoot', 'projectRoot', 'sha256'],
  ),
  'agents/list': object({ sessionId: id, workspaceRoot: string }, ['sessionId', 'workspaceRoot']),
  'agents/inspect': object({ sessionId: id, workspaceRoot: string, name: id }, [
    'sessionId',
    'workspaceRoot',
  ]),
  'agents/importScan': object(
    { sessionId: id, workspaceRoot: string, scope: enumeration('global', 'project') },
    ['sessionId', 'workspaceRoot'],
  ),
  'agents/importRun': object(
    {
      sessionId: id,
      workspaceRoot: string,
      scope: enumeration('global', 'project'),
      items: {
        type: 'array',
        maxItems: 256,
        items: object({ harness: id, name: id, sourceDigest: id }),
      },
      overwrite: boolean,
    },
    ['sessionId', 'workspaceRoot', 'overwrite'],
  ),
  'memory/state': object({ sessionId: id, workspaceRoot: string }, ['sessionId', 'workspaceRoot']),
  'memory/write': object(
    {
      sessionId: id,
      workspaceRoot: string,
      path: string,
      content: { type: 'string', maxLength: 131072 },
      delete: boolean,
    },
    ['sessionId', 'workspaceRoot', 'path', 'content', 'delete'],
  ),
  'insights/snapshot': object(
    { sessionId: id, workspaceRoot: string, days: { type: 'integer', minimum: 1, maximum: 90 } },
    ['sessionId', 'workspaceRoot', 'days'],
  ),
  'insights/rebuild': object({ sessionId: id, workspaceRoot: string }, [
    'sessionId',
    'workspaceRoot',
  ]),
  'lsp/status': object({ sessionId: id, workspaceRoot: string }, ['sessionId', 'workspaceRoot']),
  'lsp/approve': object({ sessionId: id, workspaceRoot: string, languageId: id }, [
    'sessionId',
    'workspaceRoot',
  ]),
  'lsp/revoke': object({ sessionId: id, workspaceRoot: string, languageId: id }, [
    'sessionId',
    'workspaceRoot',
  ]),
  'host/shutdown': empty,
} as const satisfies Record<string, WireSchema>;

/** 审批响应拒绝额外字段，阻止客户端借回复改写实际工具参数。 */
export const APPROVAL_RESPONSE_SCHEMA = object({
  choice: enumeration(
    'allow_once',
    'allow_session',
    'allow_project',
    'allow_global',
    'deny_once',
    'deny_session',
    'cancel',
  ),
});

/** 只有公开、稳定的事件数据允许跨进程，Provider signature 等私有字段不在目录。 */
export const EVENT_PAYLOAD_SCHEMAS = {
  text_delta: object({ text: { type: 'string', maxLength: 1_048_576 } }),
  thinking_delta: object({ text: { type: 'string', maxLength: 1_048_576 }, blockId: id }, [
    'blockId',
  ]),
  tool_start: object({ toolId: id, toolName: id, target: string }),
  tool_progress: object({
    toolId: id,
    toolName: id,
    elapsedMs: integer,
    outputBytes: integer,
  }),
  tool_finish: object({
    toolId: id,
    result: { type: 'string', maxLength: 1_048_576 },
    isError: boolean,
    truncated: boolean,
  }),
  run_started: object({ clientOperationId: id }),
  run_settled: object({ outcome: enumeration('completed', 'failed', 'cancelled') }),
  stream_reset: object({ step: integer, attempt: integer }),
  retry_scheduled: object({
    step: integer,
    attempt: integer,
    maxRetries: integer,
    delayMs: integer,
    nextRetryAt: integer,
    category: id,
    message: { type: 'string', maxLength: 16_384 },
  }),
  approval_closed: object({ approvalId: id }),
  question_requested: object(
    {
      requestId: id,
      questions: { type: 'array', items: questionItemSchema, maxItems: 8 },
      sessionId: id,
      runId: id,
      toolCallId: id,
    },
    ['sessionId', 'runId', 'toolCallId'],
  ),
  question_resolved: object({
    requestId: id,
    resolution: questionResolutionSchema,
  }),
  diagnostic: object({ code: id, message: string }),
} as const satisfies Record<string, WireSchema>;
