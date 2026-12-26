/**
 * @fileoverview v0.1.16 多 Agent 协作审查 DTO 与 Zod Schema（从 `contracts-v0116.ts` 拆出以严守单文件 600 行上限）。
 */

import { z } from 'zod';

const id = z.string().min(1).max(256);

/** 协作审查参与方身份引用。 */
export const collaborationAgentRefSchema = z
  .object({
    kind: z.enum(['native', 'custom_agent', 'external']),
    id,
    label: z.string().max(200).optional(),
  })
  .strict();

/** 协作审查参与方身份 DTO。 */
export type DesktopCollaborationAgentRef = z.infer<typeof collaborationAgentRefSchema>;

/** 协作审查目标范围输入（发起 `/review` 或在途追加时使用）。 */
export const collaborationTargetInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('turn_delta'),
      turnId: id.optional(),
      baselineTree: id.optional(),
      snapshotTree: id.optional(),
      skippedUntrackedFiles: z.array(z.string().max(1024)).max(500).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('uncommitted_changes'),
      baselineTree: id.optional(),
      snapshotTree: id.optional(),
      skippedUntrackedFiles: z.array(z.string().max(1024)).max(500).optional(),
    })
    .strict(),
  z.object({ kind: z.literal('commit'), commitSha: id, parentSha: id.optional() }).strict(),
  z
    .object({
      kind: z.literal('reply_advisory'),
      turnId: id.optional(),
      messageId: id.optional(),
      replyText: z.string().max(256_000).optional(),
    })
    .strict(),
]);

/** 协作审查目标范围 DTO。 */
export type DesktopCollaborationTarget = z.infer<typeof collaborationTargetInputSchema>;

/** 随 `run.start` / `external.open` / `external.prompt` 原子绑定的内联协作意图。 */
export const inlineCollaborationIntentSchema = z
  .object({
    action: z.enum(['review_after_turn', 'review_and_fix', 'multi_review']),
    reviewer: collaborationAgentRefSchema,
    targetKind: z
      .enum(['turn_delta', 'uncommitted_changes', 'commit', 'reply_advisory'])
      .optional(),
    commitSha: id.optional(),
    maxRounds: z.number().int().min(1).max(3).optional(),
    multiReviewCount: z.number().int().min(1).max(5).optional(),
    autoFix: z.boolean().optional(),
    requireChecksPassed: z.boolean().optional(),
  })
  .strict();

/** 内联协作意图 DTO。 */
export type DesktopInlineCollaborationIntent = z.infer<typeof inlineCollaborationIntentSchema>;

/** 审查问题代码行区间（1-based 闭区间）。 */
export const collaborationLineRangeSchema = z
  .object({ start: z.number().int().positive(), end: z.number().int().positive() })
  .strict();

/** 单条结构化审查问题 DTO Schema。 */
export const collaborationFindingSchema = z
  .object({
    id,
    severity: z.enum(['blocker', 'high', 'medium', 'low', 'info']),
    confidenceScore: z.number().min(0).max(1),
    category: z.string().max(128).optional(),
    path: z.string().max(1024),
    side: z.enum(['old', 'new', 'file']),
    lineRange: collaborationLineRangeSchema.optional(),
    title: z.string().max(512),
    body: z.string().max(16_384),
    evidence: z.string().max(16_384),
    suggestion: z.string().max(16_384).optional(),
    fingerprint: id,
    disposition: z.enum([
      'open',
      'accepted',
      'fixed_claimed',
      'verified',
      'rejected',
      'deferred',
      'dismissed_by_user',
    ]),
    userNote: z.string().max(4_096).optional(),
    firstSeenRound: z.number().int().positive().optional(),
    lastSeenRound: z.number().int().positive().optional(),
    disputed: z.boolean().optional(),
  })
  .strict();

/** 审查问题 DTO。 */
export type DesktopCollaborationFinding = z.infer<typeof collaborationFindingSchema>;

/** 审查覆盖缺口条目 Schema。 */
export const collaborationCoverageGapSchema = z
  .object({
    kind: z.enum([
      'skipped_untracked',
      'binary_file',
      'lfs_pointer',
      'submodule_gitlink',
      'truncated_budget',
      'excluded_or_sensitive',
      'symlink_rejected',
      'context_omitted',
    ]),
    path: z.string().max(1024),
    reason: z.string().max(512),
  })
  .strict();

/** 自动化验证检查条目 Schema。 */
export const collaborationCheckResultSchema = z
  .object({
    name: z.string().max(256),
    status: z.enum(['passed', 'failed', 'skipped', 'not_run']),
    exitCode: z.number().int().optional(),
    summary: z.string().max(2_048).optional(),
  })
  .strict();

const collaborationVerdictSchema = z.enum([
  'approved',
  'changes_requested',
  'needs_discussion',
  'blocked',
]);
const collaborationStatusSchema = z.enum([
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
]);
const collaborationPhaseSchema = z.enum([
  'capture_baseline',
  'capture_snapshot',
  'build_package',
  'review',
  'parse_report',
  'dispatch_fix',
  'multi_review',
  'cleanup',
]);
const collaborationPendingActionSchema = z.enum([
  'confirm_fix',
  'resolve_stale_snapshot',
  'retry_or_abort_round',
  'confirm_reconciled_step',
  'resolve_disputed_findings',
]);

/** 单轮审查摘要记录 Schema。 */
export const collaborationRoundRecordSchema = z
  .object({
    round: z.number().int().positive(),
    attempt: z.number().int().positive(),
    snapshotTree: id.optional(),
    previousSnapshotTree: id.optional(),
    snapshotRefName: z.string().max(256).optional(),
    status: z.enum(['running', 'completed', 'report_invalid', 'review_failed', 'cancelled']),
    reportFile: z.string().max(256).optional(),
    verdict: collaborationVerdictSchema.optional(),
    coverage: z.enum(['complete', 'partial']).optional(),
    findingCount: z.number().int().nonnegative(),
    openBlockingCount: z.number().int().nonnegative(),
    failureReason: z
      .enum([
        'report_invalid',
        'truncated',
        'timeout',
        'sandbox_violation',
        'executor_error',
        'zero_changes',
      ])
      .optional(),
    rawRedactedExcerpt: z.string().max(16_384).optional(),
    fixDispatched: z.boolean().optional(),
    fixSnapshotTree: id.optional(),
    startedAt: z.number().int().nonnegative(),
    finishedAt: z.number().int().nonnegative().optional(),
    durationMs: z.number().int().nonnegative().optional(),
  })
  .strict();

/** 固定快照独立多次检查汇总 Schema。 */
export const collaborationMultiReviewSummarySchema = z
  .object({
    snapshotTree: id.optional(),
    reviewerCount: z.number().int().positive(),
    completedCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
    verdicts: z.array(collaborationVerdictSchema).max(16),
    consensusFindings: z.array(collaborationFindingSchema).max(500),
    divergentFindings: z
      .array(
        z
          .object({
            finding: collaborationFindingSchema,
            agreedBy: z.array(z.number().int().positive()).max(16),
          })
          .strict(),
      )
      .max(500),
  })
  .strict();

/** 协作审查主运行记录 Schema（与 Host `CollaborationRun` 1:1 对齐）。 */
export const collaborationRunSchema = z
  .object({
    runId: id,
    projectKey: id,
    sessionId: id,
    anchorTurnId: id.optional(),
    executor: collaborationAgentRefSchema,
    reviewer: collaborationAgentRefSchema,
    target: collaborationTargetInputSchema,
    mode: z.enum(['iterative_review', 'fixed_snapshot_multi_review']),
    maxRounds: z.number().int().min(1).max(5),
    multiReviewCount: z.number().int().min(1).max(5).optional(),
    autoFix: z.boolean(),
    requireChecksPassed: z.boolean(),
    status: collaborationStatusSchema,
    phase: collaborationPhaseSchema,
    validRoundsCompleted: z.number().int().nonnegative(),
    currentRound: z.number().int().positive(),
    currentAttempt: z.number().int().positive(),
    baselineTree: id.optional(),
    latestSnapshotTree: id.optional(),
    snapshotRefs: z.array(z.string().max(256)).max(32),
    findings: z.array(collaborationFindingSchema).max(500),
    rounds: z.array(collaborationRoundRecordSchema).max(32),
    multiReviewSummary: collaborationMultiReviewSummarySchema.optional(),
    pendingAction: collaborationPendingActionSchema.optional(),
    pendingReason: z.string().max(2_048).optional(),
    cancelGeneration: z.number().int().nonnegative(),
    version: z.number().int().positive(),
    seq: z.number().int().positive(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    completedAt: z.number().int().nonnegative().optional(),
  })
  .strict();

/** 协作审查运行态 DTO。 */
export type DesktopCollaborationRun = z.infer<typeof collaborationRunSchema>;

/** 单轮脱敏完整审查报告 Schema。 */
export const collaborationReviewReportSchema = z
  .object({
    verdict: collaborationVerdictSchema,
    coverage: z.enum(['complete', 'partial']),
    coverageGaps: z.array(collaborationCoverageGapSchema).max(500),
    summary: z.string().max(16_384),
    findings: z.array(collaborationFindingSchema).max(500),
    checks: z.array(collaborationCheckResultSchema).max(100),
    rawRedactedExcerpt: z.string().max(16_384).optional(),
  })
  .strict();

/** 单轮审查报告 DTO。 */
export type DesktopCollaborationReviewReport = z.infer<typeof collaborationReviewReportSchema>;

/** 协作审查轻量级增量事件 Schema。 */
export const collaborationUpdateEventSchema = z
  .object({
    runId: id,
    seq: z.number().int().positive(),
    version: z.number().int().positive(),
    phase: collaborationPhaseSchema,
    round: z.number().int().positive(),
    status: collaborationStatusSchema,
    pendingAction: collaborationPendingActionSchema.optional(),
    summary: z.string().max(2_048).optional(),
    timestamp: z.number().int().nonnegative(),
  })
  .strict();

/** 协作审查增量事件 DTO。 */
export type DesktopCollaborationUpdateEvent = z.infer<typeof collaborationUpdateEventSchema>;

/** 用户对单条审查问题的处置更新 Schema。 */
export const collaborationFindingDispositionUpdateSchema = z
  .object({
    findingId: id,
    action: z.enum(['adopt', 'dismiss', 'reopen']),
    userNote: z.string().max(4_096).optional(),
  })
  .strict();

/** 协作审查通知载荷（挂入主 `NOTIFICATION` 联合体）。 */
export const collaborationUpdatedNotificationSchema = z
  .object({
    type: z.literal('collaboration.updated'),
    workspaceId: id,
    sessionId: id,
    event: collaborationUpdateEventSchema,
    run: collaborationRunSchema.optional(),
  })
  .strict();
