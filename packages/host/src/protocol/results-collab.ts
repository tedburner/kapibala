/**
 * @fileoverview Protocol v2 v0.1.16 响应与通知 Schema 切片。
 */

import { wireCollaborationAgentRefSchema, wireCollaborationTargetSchema } from './schema-collab.js';
import type { WireSchema } from './schema.js';
import type {
  WireCollaborationReviewReport,
  WireCollaborationRun,
  WireFileReferenceSnippet,
} from './types-collab.js';

const text = { type: 'string' } as const;
const id = { type: 'string', minLength: 1, maxLength: 256 } as const;
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const number = { type: 'number', minimum: 0, maximum: 1 } as const;
const bool = { type: 'boolean' } as const;
const enumeration = <const Values extends readonly string[]>(...values: Values) => ({
  type: 'string' as const,
  enum: values,
});
const array = <const S extends WireSchema>(items: S) => ({
  type: 'array' as const,
  items,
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

const verdictEnum = enumeration('approved', 'changes_requested', 'needs_discussion', 'blocked');
const statusEnum = enumeration(
  'pending',
  'reviewing',
  'awaiting_fix_confirmation',
  'fixing',
  'awaiting_confirmation',
  'awaiting_user_decision',
  'snapshot_stale',
  'report_invalid',
  'review_failed',
  'approved',
  'completed_with_findings',
  'cancelled',
);
const phaseEnum = enumeration(
  'capture_baseline',
  'capture_snapshot',
  'build_package',
  'review',
  'parse_report',
  'dispatch_fix',
  'multi_review',
  'cleanup',
);
const pendingActionEnum = enumeration(
  'confirm_fix',
  'resolve_stale_snapshot',
  'retry_or_abort_round',
  'confirm_reconciled_step',
  'resolve_disputed_findings',
);

const findingSchema = object(
  {
    id,
    severity: enumeration('blocker', 'high', 'medium', 'low', 'info'),
    confidenceScore: number,
    category: text,
    path: text,
    side: enumeration('old', 'new', 'file'),
    lineRange: object({ start: integer, end: integer }),
    title: text,
    body: text,
    evidence: text,
    suggestion: text,
    fingerprint: id,
    disposition: enumeration(
      'open',
      'accepted',
      'fixed_claimed',
      'verified',
      'rejected',
      'deferred',
      'dismissed_by_user',
    ),
    userNote: text,
    firstSeenRound: integer,
    lastSeenRound: integer,
    disputed: bool,
  },
  [
    'category',
    'lineRange',
    'suggestion',
    'userNote',
    'firstSeenRound',
    'lastSeenRound',
    'disputed',
  ],
);

const coverageGapSchema = object({
  kind: enumeration(
    'skipped_untracked',
    'binary_file',
    'lfs_pointer',
    'submodule_gitlink',
    'truncated_budget',
    'excluded_or_sensitive',
    'symlink_rejected',
    'context_omitted',
  ),
  path: text,
  reason: text,
});

const checkResultSchema = object(
  {
    name: text,
    status: enumeration('passed', 'failed', 'skipped', 'not_run'),
    exitCode: { type: 'integer', minimum: -2147483648, maximum: 2147483647 },
    summary: text,
  },
  ['exitCode', 'summary'],
);

const roundRecordSchema = object(
  {
    round: integer,
    attempt: integer,
    snapshotTree: id,
    previousSnapshotTree: id,
    snapshotRefName: text,
    status: enumeration('running', 'completed', 'report_invalid', 'review_failed', 'cancelled'),
    reportFile: text,
    verdict: verdictEnum,
    coverage: enumeration('complete', 'partial'),
    findingCount: integer,
    openBlockingCount: integer,
    failureReason: enumeration(
      'report_invalid',
      'truncated',
      'timeout',
      'sandbox_violation',
      'executor_error',
      'zero_changes',
    ),
    rawRedactedExcerpt: text,
    fixDispatched: bool,
    fixSnapshotTree: id,
    startedAt: integer,
    finishedAt: integer,
    durationMs: integer,
  },
  [
    'snapshotTree',
    'previousSnapshotTree',
    'snapshotRefName',
    'reportFile',
    'verdict',
    'coverage',
    'failureReason',
    'rawRedactedExcerpt',
    'fixDispatched',
    'fixSnapshotTree',
    'finishedAt',
    'durationMs',
  ],
);

const collaborationRunSchema = object(
  {
    runId: id,
    projectKey: id,
    sessionId: id,
    anchorTurnId: id,
    executor: wireCollaborationAgentRefSchema,
    reviewer: wireCollaborationAgentRefSchema,
    target: wireCollaborationTargetSchema,
    mode: enumeration('iterative_review', 'fixed_snapshot_multi_review'),
    maxRounds: integer,
    multiReviewCount: integer,
    autoFix: bool,
    requireChecksPassed: bool,
    status: statusEnum,
    phase: phaseEnum,
    validRoundsCompleted: integer,
    currentRound: integer,
    currentAttempt: integer,
    baselineTree: id,
    latestSnapshotTree: id,
    snapshotRefs: array(text),
    findings: array(findingSchema),
    rounds: array(roundRecordSchema),
    pendingAction: pendingActionEnum,
    pendingReason: text,
    cancelGeneration: integer,
    version: integer,
    seq: integer,
    createdAt: integer,
    updatedAt: integer,
    completedAt: integer,
  },
  [
    'anchorTurnId',
    'multiReviewCount',
    'baselineTree',
    'latestSnapshotTree',
    'pendingAction',
    'pendingReason',
    'completedAt',
  ],
);

const collaborationReportSchema = object(
  {
    verdict: verdictEnum,
    coverage: enumeration('complete', 'partial'),
    coverageGaps: array(coverageGapSchema),
    summary: text,
    findings: array(findingSchema),
    checks: array(checkResultSchema),
    rawRedactedExcerpt: text,
  },
  ['rawRedactedExcerpt'],
);

/** `collaboration/updated` 通知载荷校验 Schema。 */
export const COLLABORATION_EVENT_SCHEMA = object(
  {
    runId: id,
    sessionId: id,
    seq: integer,
    version: integer,
    phase: phaseEnum,
    round: integer,
    status: statusEnum,
    pendingAction: pendingActionEnum,
    summary: text,
    timestamp: integer,
  },
  ['pendingAction', 'summary'],
);

/** v0.1.16 新增方法的成功结果类型；由 `RequestResults` 扩展合并。 */
export interface V0116RequestResults {
  'reference/readFile': WireFileReferenceSnippet;
  'external/rename': { sessionId: string; title: string; customTitle: true };
  'collaboration/start': { run: WireCollaborationRun };
  'collaboration/get': { run: WireCollaborationRun | null; runs?: WireCollaborationRun[] };
  'collaboration/report': {
    runId: string;
    round: number;
    report: WireCollaborationReviewReport;
    nextCursor?: number;
    totalFindings: number;
  };
  'collaboration/resume': { run: WireCollaborationRun };
  'collaboration/cancel': { run: WireCollaborationRun };
}

/** v0.1.16 响应 Schema 切片；合并进 `RESULT_SCHEMAS`。 */
export const V0116_RESULT_SCHEMAS = {
  'reference/readFile': object({
    sourceProjectKey: id,
    projectDisplayName: text,
    isCrossProject: bool,
    relativePath: text,
    startLine: integer,
    endLine: integer,
    totalLines: integer,
    text,
    truncated: bool,
    contentDigest: text,
  }),
  'external/rename': object({
    sessionId: id,
    title: text,
    customTitle: { type: 'boolean', enum: [true] as const },
  }),
  'collaboration/start': object({ run: collaborationRunSchema }),
  'collaboration/get': object(
    {
      run: { anyOf: [collaborationRunSchema, { type: 'null' }] },
      runs: array(collaborationRunSchema),
    },
    ['runs'],
  ),
  'collaboration/report': object(
    {
      runId: id,
      round: integer,
      report: collaborationReportSchema,
      nextCursor: integer,
      totalFindings: integer,
    },
    ['nextCursor'],
  ),
  'collaboration/resume': object({ run: collaborationRunSchema }),
  'collaboration/cancel': object({ run: collaborationRunSchema }),
} as const satisfies Record<string, WireSchema>;

const fixed =
  <const K extends keyof typeof V0116_RESULT_SCHEMAS>(key: K) =>
  () =>
    key;

/** v0.1.16 结果选择器切片；合并进 `RESULT_SELECTORS`。 */
export const V0116_RESULT_SELECTORS = {
  'reference/readFile': fixed('reference/readFile'),
  'external/rename': fixed('external/rename'),
  'collaboration/start': fixed('collaboration/start'),
  'collaboration/get': fixed('collaboration/get'),
  'collaboration/report': fixed('collaboration/report'),
  'collaboration/resume': fixed('collaboration/resume'),
  'collaboration/cancel': fixed('collaboration/cancel'),
} as const;
