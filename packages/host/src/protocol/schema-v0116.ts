/**
 * @fileoverview Protocol v2 v0.1.16 请求 Schema 切片（跨项目引用、外部会话重命名与多 Agent 协作审查）。
 */

import type { WireSchema } from './schema.js';

const string = { type: 'string', minLength: 1, maxLength: 1_048_576 } as const;
const id = { ...string, maxLength: 256 } as const;
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const boolean = { type: 'boolean' } as const;
const enumeration = <const Values extends readonly string[]>(...values: Values) => ({
  type: 'string' as const,
  enum: values,
});
const object = <
  const P extends Record<string, WireSchema>,
  const O extends readonly (keyof P & string)[] = readonly [],
>(
  properties: P,
  optional?: O,
) => ({
  type: 'object' as const,
  properties,
  required: Object.keys(properties).filter((key) => !optional?.includes(key)) as Exclude<
    keyof P,
    O[number]
  >[],
  additionalProperties: false as const,
});

/** 协作审查参与方 wire 请求 Schema。 */
export const wireCollaborationAgentRefSchema = object(
  {
    kind: enumeration('native', 'custom_agent', 'external'),
    id,
    label: { type: 'string', maxLength: 200 },
  },
  ['label'],
);

/** 协作审查范围目标 wire 请求 Schema。 */
export const wireCollaborationTargetSchema = {
  anyOf: [
    object(
      {
        kind: enumeration('turn_delta'),
        turnId: id,
        baselineTree: id,
        snapshotTree: id,
        skippedUntrackedFiles: {
          type: 'array',
          items: { type: 'string', maxLength: 1_024 },
          maxItems: 500,
        },
      },
      ['turnId', 'baselineTree', 'snapshotTree', 'skippedUntrackedFiles'],
    ),
    object(
      {
        kind: enumeration('uncommitted_changes'),
        baselineTree: id,
        snapshotTree: id,
        skippedUntrackedFiles: {
          type: 'array',
          items: { type: 'string', maxLength: 1_024 },
          maxItems: 500,
        },
      },
      ['baselineTree', 'snapshotTree', 'skippedUntrackedFiles'],
    ),
    object(
      {
        kind: enumeration('commit'),
        commitSha: id,
        parentSha: id,
      },
      ['parentSha'],
    ),
    object(
      {
        kind: enumeration('reply_advisory'),
        turnId: id,
        messageId: id,
        replyText: { type: 'string', maxLength: 256_000 },
      },
      ['turnId', 'messageId', 'replyText'],
    ),
  ],
} as const;

const findingDispositionUpdateSchema = object(
  {
    findingId: id,
    action: enumeration('adopt', 'dismiss', 'reopen'),
    userNote: { type: 'string', maxLength: 4_096 },
  },
  ['userNote'],
);

/** v0.1.16 新增 RPC 请求参数 Schema 切片，由 `REQUEST_SCHEMAS` 合并。 */
export const V0116_REQUEST_SCHEMAS = {
  'reference/readFile': object(
    {
      workspaceRoot: string,
      sourceProjectKey: id,
      relativePath: { type: 'string', minLength: 1, maxLength: 1_024 },
      startLine: { ...integer, minimum: 1, maximum: 1_000_000 },
      endLine: { ...integer, minimum: 1, maximum: 1_000_000 },
    },
    ['sourceProjectKey', 'startLine', 'endLine'],
  ),
  'external/rename': object({
    sessionId: id,
    title: { type: 'string', minLength: 1, maxLength: 200 },
  }),
  'collaboration/start': object(
    {
      workspaceRoot: string,
      sessionId: id,
      isExternal: boolean,
      anchorTurnId: id,
      requestId: id,
      reviewer: wireCollaborationAgentRefSchema,
      target: wireCollaborationTargetSchema,
      taskSummary: { type: 'string', maxLength: 8_192 },
      mode: enumeration('iterative_review', 'fixed_snapshot_multi_review'),
      maxRounds: { ...integer, minimum: 1, maximum: 3 },
      multiReviewCount: { ...integer, minimum: 1, maximum: 5 },
      autoFix: boolean,
      requireChecksPassed: boolean,
    },
    [
      'isExternal',
      'anchorTurnId',
      'requestId',
      'taskSummary',
      'mode',
      'maxRounds',
      'multiReviewCount',
      'autoFix',
      'requireChecksPassed',
    ],
  ),
  'collaboration/get': object(
    {
      workspaceRoot: string,
      runId: id,
      sessionId: id,
      afterSeq: integer,
    },
    ['runId', 'sessionId', 'afterSeq'],
  ),
  'collaboration/report': object(
    {
      workspaceRoot: string,
      runId: id,
      round: { ...integer, minimum: 1 },
      cursor: integer,
      limit: { ...integer, minimum: 1, maximum: 200 },
    },
    ['cursor', 'limit'],
  ),
  'collaboration/resume': object(
    {
      workspaceRoot: string,
      runId: id,
      expectedVersion: { ...integer, minimum: 1 },
      action: enumeration(
        'send_fix',
        'send_fix_on_latest_tree',
        're_review_latest_tree',
        'retry_invalid_round',
        'accept_and_finish',
        'update_finding_dispositions',
      ),
      findingDispositions: {
        type: 'array',
        items: findingDispositionUpdateSchema,
        maxItems: 200,
      },
      selectedFindingIds: { type: 'array', items: id, maxItems: 200 },
    },
    ['findingDispositions', 'selectedFindingIds'],
  ),
  'collaboration/cancel': object(
    {
      workspaceRoot: string,
      runId: id,
      reason: { type: 'string', maxLength: 512 },
    },
    ['reason'],
  ),
} as const satisfies Record<string, WireSchema>;
