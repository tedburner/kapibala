/**
 * @fileoverview Protocol v2 v0.1.16 增量 wire 类型定义（跨项目引用、外部会话重命名与多 Agent 协作审查）。
 *
 * 设计约束：
 * - 纯 TypeScript 零 Node/Host 依赖；
 * - 所有跨项目与协作审查载荷严格使用不透明 `projectKey` 与相对路径，零裸绝对路径。
 */

/** 协作审查参与方 wire 身份引用。 */
export interface WireCollaborationAgentRef {
  kind: 'native' | 'custom_agent' | 'external';
  id: string;
  label?: string;
}

/** 协作审查范围目标 wire 形状。 */
export type WireCollaborationTarget =
  | {
      kind: 'turn_delta';
      turnId?: string;
      baselineTree?: string;
      snapshotTree?: string;
      skippedUntrackedFiles?: string[];
    }
  | {
      kind: 'uncommitted_changes';
      baselineTree?: string;
      snapshotTree?: string;
      skippedUntrackedFiles?: string[];
    }
  | {
      kind: 'commit';
      commitSha: string;
      parentSha?: string;
    }
  | {
      kind: 'reply_advisory';
      turnId?: string;
      messageId?: string;
      replyText?: string;
    };

/** 单条审查问题 wire 形状。 */
export interface WireCollaborationFinding {
  id: string;
  severity: 'blocker' | 'high' | 'medium' | 'low' | 'info';
  confidenceScore: number;
  category?: string;
  path: string;
  side: 'old' | 'new' | 'file';
  lineRange?: { start: number; end: number };
  title: string;
  body: string;
  evidence: string;
  suggestion?: string;
  fingerprint: string;
  disposition:
    | 'open'
    | 'accepted'
    | 'fixed_claimed'
    | 'verified'
    | 'rejected'
    | 'deferred'
    | 'dismissed_by_user';
  userNote?: string;
  firstSeenRound?: number;
  lastSeenRound?: number;
  disputed?: boolean;
}

/** 审查覆盖缺口条目 wire 形状。 */
export interface WireCollaborationCoverageGap {
  kind:
    | 'skipped_untracked'
    | 'binary_file'
    | 'lfs_pointer'
    | 'submodule_gitlink'
    | 'truncated_budget'
    | 'excluded_or_sensitive'
    | 'symlink_rejected'
    | 'context_omitted';
  path: string;
  reason: string;
}

/** 自动化验证检查条目 wire 形状。 */
export interface WireCollaborationCheckResult {
  name: string;
  status: 'passed' | 'failed' | 'skipped' | 'not_run';
  exitCode?: number;
  summary?: string;
}

/** 单轮审查结论 wire 枚举。 */
export type WireCollaborationVerdict =
  | 'approved'
  | 'changes_requested'
  | 'needs_discussion'
  | 'blocked';

/** 协作运行状态机 wire 枚举。 */
export type WireCollaborationRunStatus =
  | 'pending'
  | 'reviewing'
  | 'awaiting_fix_confirmation'
  | 'fixing'
  | 'awaiting_confirmation'
  | 'awaiting_user_decision'
  | 'snapshot_stale'
  | 'report_invalid'
  | 'review_failed'
  | 'approved'
  | 'completed_with_findings'
  | 'cancelled';

/** 协作阶段 wire 枚举。 */
export type WireCollaborationPhase =
  | 'capture_baseline'
  | 'capture_snapshot'
  | 'build_package'
  | 'review'
  | 'parse_report'
  | 'dispatch_fix'
  | 'multi_review'
  | 'cleanup';

/** 待用户决策动作 wire 枚举。 */
export type WireCollaborationPendingAction =
  | 'confirm_fix'
  | 'resolve_stale_snapshot'
  | 'retry_or_abort_round'
  | 'confirm_reconciled_step'
  | 'resolve_disputed_findings';

/** 单轮审查摘要 wire 形状。 */
export interface WireCollaborationRoundRecord {
  round: number;
  attempt: number;
  snapshotTree?: string;
  previousSnapshotTree?: string;
  snapshotRefName?: string;
  status: 'running' | 'completed' | 'report_invalid' | 'review_failed' | 'cancelled';
  reportFile?: string;
  verdict?: WireCollaborationVerdict;
  coverage?: 'complete' | 'partial';
  findingCount: number;
  openBlockingCount: number;
  failureReason?:
    | 'report_invalid'
    | 'truncated'
    | 'timeout'
    | 'sandbox_violation'
    | 'executor_error'
    | 'zero_changes';
  rawRedactedExcerpt?: string;
  fixDispatched?: boolean;
  fixSnapshotTree?: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
}

/** 协作审查主运行记录 wire 形状。 */
export interface WireCollaborationRun {
  runId: string;
  projectKey: string;
  sessionId: string;
  anchorTurnId?: string;
  executor: WireCollaborationAgentRef;
  reviewer: WireCollaborationAgentRef;
  target: WireCollaborationTarget;
  mode: 'iterative_review' | 'fixed_snapshot_multi_review';
  maxRounds: number;
  multiReviewCount?: number;
  autoFix: boolean;
  requireChecksPassed: boolean;
  status: WireCollaborationRunStatus;
  phase: WireCollaborationPhase;
  validRoundsCompleted: number;
  currentRound: number;
  currentAttempt: number;
  baselineTree?: string;
  latestSnapshotTree?: string;
  snapshotRefs: string[];
  findings: WireCollaborationFinding[];
  rounds: WireCollaborationRoundRecord[];
  pendingAction?: WireCollaborationPendingAction;
  pendingReason?: string;
  cancelGeneration: number;
  version: number;
  seq: number;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

/** 单轮脱敏审查报告 wire 形状。 */
export interface WireCollaborationReviewReport {
  verdict: WireCollaborationVerdict;
  coverage: 'complete' | 'partial';
  coverageGaps: WireCollaborationCoverageGap[];
  summary: string;
  findings: WireCollaborationFinding[];
  checks: WireCollaborationCheckResult[];
  rawRedactedExcerpt?: string;
}

/** `collaboration/updated` 通知载荷（仅承载单调序号与轻量摘要状态，不广播大补丁）。 */
export interface WireCollaborationUpdateEvent {
  runId: string;
  sessionId: string;
  seq: number;
  version: number;
  phase: WireCollaborationPhase;
  round: number;
  status: WireCollaborationRunStatus;
  pendingAction?: WireCollaborationPendingAction;
  summary?: string;
  timestamp: number;
}

/** 跨项目文件/行段只读片段 wire 形状。 */
export interface WireFileReferenceSnippet {
  sourceProjectKey: string;
  projectDisplayName: string;
  isCrossProject: boolean;
  relativePath: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  text: string;
  truncated: boolean;
  contentDigest: string;
}

/** 用户对单条审查问题的处置更新 wire 形状。 */
export interface WireCollaborationFindingDispositionUpdate {
  findingId: string;
  action: 'adopt' | 'dismiss' | 'reopen';
  userNote?: string;
}

/** v0.1.16 新增 RPC 的请求参数；由 `RequestParams` 扩展合并。 */
export interface V0116RequestParams {
  'reference/readFile': {
    workspaceRoot: string;
    sourceProjectKey?: string;
    relativePath: string;
    startLine?: number;
    endLine?: number;
  };
  'external/rename': {
    sessionId: string;
    title: string;
  };
  'collaboration/start': {
    workspaceRoot: string;
    sessionId: string;
    isExternal?: boolean;
    anchorTurnId?: string;
    requestId?: string;
    reviewer: WireCollaborationAgentRef;
    target: WireCollaborationTarget;
    taskSummary?: string;
    mode?: 'iterative_review' | 'fixed_snapshot_multi_review';
    maxRounds?: number;
    multiReviewCount?: number;
    autoFix?: boolean;
    requireChecksPassed?: boolean;
  };
  'collaboration/get': {
    workspaceRoot: string;
    runId?: string;
    sessionId?: string;
    afterSeq?: number;
  };
  'collaboration/report': {
    workspaceRoot: string;
    runId: string;
    round: number;
    cursor?: number;
    limit?: number;
  };
  'collaboration/resume': {
    workspaceRoot: string;
    runId: string;
    expectedVersion: number;
    action:
      | 'send_fix'
      | 'send_fix_on_latest_tree'
      | 're_review_latest_tree'
      | 'retry_invalid_round'
      | 'accept_and_finish'
      | 'update_finding_dispositions';
    findingDispositions?: WireCollaborationFindingDispositionUpdate[];
    selectedFindingIds?: string[];
  };
  'collaboration/cancel': {
    workspaceRoot: string;
    runId: string;
    reason?: string;
  };
}

/** `reference/candidates` 扩展参数（支持 `scope: 'trusted'` 跨项目与分页）。 */
export interface WireReferenceCandidatesParams {
  workspaceRoot: string;
  limit?: number;
  offset?: number;
  scope?: 'current' | 'trusted';
  excludeSessionId?: string;
}

/** `reference/search` 扩展参数（支持两阶段跨项目检索与分页）。 */
export interface WireReferenceSearchParams {
  workspaceRoot: string;
  query: string;
  limit?: number;
  offset?: number;
  scope?: 'current' | 'trusted';
  excludeSessionId?: string;
}

/** `reference/read` 扩展参数（支持 `sourceProjectKey` 跨项目与 `untilRecordId` 截止锚点）。 */
export interface WireReferenceReadParams {
  workspaceRoot: string;
  sessionId: string;
  recordIds?: string[];
  branchId?: string;
  limit?: number;
  sourceProjectKey?: string;
  untilRecordId?: string;
}
