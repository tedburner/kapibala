/**
 * @fileoverview 协作审查运行器上下文重建、快照锚定、审查包构建与固定快照多审查辅助模块。
 *
 * 从 `review-runner.ts` 拆出，确保运行器单文件严格满足 ≤600 行门禁，同时统一处理重启后的
 * 运行时上下文懒重建、防 GC 引用清理与脱敏读取。
 */

import { redactText } from '../redaction.js';
import { auditFixDispatched } from './review-audit.js';
import type { CollaborationReviewLedger, LedgerStepKeyInput } from './review-ledger.js';
import * as pkgMod from './review-package.js';
import * as parser from './review-parser.js';
import type * as T from './review-types.js';
import {
  CollaborationError,
  REVIEW_DATA_HEADER,
  isTerminalCollaborationStatus,
} from './review-types.js';

/** 将脱敏审查包渲染为供独立受限审查者消费的只读提示词，强约束仅输出单个合法 JSON 报告对象。 */
export function renderReviewPackagePrompt(
  pkg: T.CollaborationReviewPackage,
  round: number,
): string {
  const out = [
    REVIEW_DATA_HEADER,
    `Independent restricted review #${round}. Output ONLY one JSON object: {"verdict","coverage","coverageGaps","summary","findings","checks"}.`,
    `## Task\n${pkg.taskSummary}`,
    pkg.kind === 'reply_advisory'
      ? `## Advisory Reply\n${pkg.advisoryReplyText ?? ''}`
      : `## Cumulative Diff (B -> Si)\n${pkg.cumulativePatch || '(empty)'}`,
  ];
  if (pkg.incrementalPatch !== undefined)
    out.push(`## Incremental Diff (Si-1 -> Si)\n${pkg.incrementalPatch || '(empty)'}`);
  if (pkg.sourceContexts.length > 0) {
    const body = pkg.sourceContexts
      .map((c) => `### ${c.path}${c.truncated ? ' (truncated)' : ''}\n${c.content}`)
      .join('\n\n');
    out.push(`## Snapshot Source Context\n${body}`);
  }
  if (pkg.coverageGaps.length > 0)
    out.push(`## Coverage Gaps\n${JSON.stringify(pkg.coverageGaps)}`);
  if (pkg.checks.length > 0) out.push(`## Check Evidence\n${JSON.stringify(pkg.checks)}`);
  if (pkg.openFindings.length > 0)
    out.push(`## Prior Findings\n${JSON.stringify(pkg.openFindings)}`);
  return out.join('\n\n');
}

/** 进程内运行上下文（含可随修复轮次更新的未跟踪跳过清单与权威检查结果）。 */
export interface CollaborationRuntimeCtx {
  readonly input: T.StartCollaborationRunInput;
  skipped: readonly string[];
  checks?: readonly T.CollaborationCheckResult[];
}

/** 构造失败状态受控错误。 */
export const badCollaborationState = (message: string) =>
  new CollaborationError('COLLABORATION_INVALID_STATE', message);

/**
 * 解析并缓存单次协作运行的进程内上下文；若进程重启导致内存 Map 丢失，
 * 通过 `resolveProjectContext` 按 `projectKey` 懒重建 Git 侧挂仓与凭据集合。
 */
export function resolveOrRebuildRuntimeCtx(
  contexts: Map<string, CollaborationRuntimeCtx>,
  run: T.CollaborationRun,
  resolveProjectContext?: T.CollaborationReviewServiceBaseOptions['resolveProjectContext'],
): CollaborationRuntimeCtx | undefined {
  const existing = contexts.get(run.runId);
  if (existing) return existing;
  const resolved = resolveProjectContext?.(run.projectKey);
  if (!resolved && run.target.kind !== 'reply_advisory') return undefined;
  const rebuilt: CollaborationRuntimeCtx = {
    input: {
      projectKey: run.projectKey,
      sessionId: run.sessionId,
      ...(run.anchorTurnId ? { anchorTurnId: run.anchorTurnId } : {}),
      ...(resolved?.projectRoot ? { projectRoot: resolved.projectRoot } : {}),
      ...(resolved?.executionRoot ? { executionRoot: resolved.executionRoot } : {}),
      ...(resolved?.sideGitDir ? { sideGitDir: resolved.sideGitDir } : {}),
      executor: run.executor,
      reviewer: run.reviewer,
      target: run.target,
      taskSummary: '代码审查（重启恢复）',
      mode: run.mode,
      maxRounds: run.maxRounds,
      ...(run.multiReviewCount ? { multiReviewCount: run.multiReviewCount } : {}),
      autoFix: run.autoFix,
      requireChecksPassed: run.requireChecksPassed,
      ...(resolved?.knownSecrets ? { knownSecrets: resolved.knownSecrets } : {}),
    },
    skipped: [],
  };
  contexts.set(run.runId, rebuilt);
  return rebuilt;
}

/** 提取 Git 快照采集上下文（`reply_advisory` 模式返回 `undefined`）。 */
export function extractGitCtx(
  contexts: Map<string, CollaborationRuntimeCtx>,
  run: T.CollaborationRun,
  resolveProjectContext?: T.CollaborationReviewServiceBaseOptions['resolveProjectContext'],
) {
  if (run.target.kind === 'reply_advisory') return undefined;
  const ctx = resolveOrRebuildRuntimeCtx(contexts, run, resolveProjectContext);
  if (!ctx) return undefined;
  const { sideGitDir, projectRoot, executionRoot } = ctx.input;
  return sideGitDir && projectRoot && executionRoot
    ? { ctx, projectRoot, executionRoot, sideGitDir }
    : undefined;
}

/** 捕获（或使用覆盖 OID）并锚定防 GC 引用。 */
export async function captureAndAnchorSnapshot(params: {
  readonly contexts: Map<string, CollaborationRuntimeCtx>;
  readonly run: T.CollaborationRun;
  readonly round: number;
  readonly captureTree: T.LiveTreeCapturer;
  readonly resolveProjectContext?: T.CollaborationReviewServiceBaseOptions['resolveProjectContext'];
  readonly treeOverride?: string;
  readonly skipOverride?: readonly string[];
}) {
  const { contexts, run, round, captureTree, resolveProjectContext, treeOverride, skipOverride } =
    params;
  const gctx = extractGitCtx(contexts, run, resolveProjectContext);
  let tree = treeOverride ?? run.latestSnapshotTree;
  if (!treeOverride && gctx) {
    const cap = await captureTree({ ...gctx, persistIndex: true });
    tree = cap.treeOid;
    gctx.ctx.skipped = cap.skippedUntrackedFiles;
  } else if (skipOverride && gctx) {
    gctx.ctx.skipped = skipOverride;
  }
  const refs = [...run.snapshotRefs];
  const sideGitDir = resolveOrRebuildRuntimeCtx(contexts, run, resolveProjectContext)?.input
    .sideGitDir;
  if (sideGitDir && tree) {
    const anc = await pkgMod.anchorCollaborationSnapshotRef({
      sideGitDir,
      runId: run.runId,
      round,
      treeOid: tree,
    });
    if (!refs.includes(anc.refName)) refs.push(anc.refName);
  }
  return { tree, refs };
}

/** 构建受限审查包（支持 Git 净差异包与无 Git 方案评审包）。 */
export async function buildRunReviewPackage(
  contexts: Map<string, CollaborationRuntimeCtx>,
  run: T.CollaborationRun,
  resolveProjectContext?: T.CollaborationReviewServiceBaseOptions['resolveProjectContext'],
): Promise<T.CollaborationReviewPackage> {
  const ctx = resolveOrRebuildRuntimeCtx(contexts, run, resolveProjectContext);
  if (!ctx) throw badCollaborationState('Missing run runtime context');
  const { sideGitDir, taskSummary, knownSecrets } = ctx.input;
  const checks = ctx.checks ?? ctx.input.checks;
  const base = { taskSummary, checks, openFindings: run.findings, knownSecrets };
  if (run.target.kind === 'reply_advisory') {
    return pkgMod.buildAdvisoryReviewPackage({ ...base, replyText: run.target.replyText });
  }
  if (!sideGitDir || !run.baselineTree || !run.latestSnapshotTree) {
    throw badCollaborationState('Missing sideGitDir or snapshot OIDs');
  }
  const prev = [...run.rounds].reverse().find((r) => r.status === 'completed');
  return pkgMod.buildReviewPackage({
    ...base,
    sideGitDir,
    baselineTree: run.baselineTree,
    snapshotTree: run.latestSnapshotTree,
    previousSnapshotTree: prev?.snapshotTree,
    skippedUntrackedFiles: ctx.skipped,
  });
}

/** 清理防 GC 引用并按需回收内存 Map。 */
export async function cleanupRunRefsAndMemory(params: {
  readonly contexts: Map<string, CollaborationRuntimeCtx>;
  readonly cancelGens: Map<string, number>;
  readonly run: T.CollaborationRun | undefined;
  readonly runId: string;
  readonly resolveProjectContext?: T.CollaborationReviewServiceBaseOptions['resolveProjectContext'];
  readonly releaseMemory?: boolean;
}): Promise<void> {
  const { contexts, cancelGens, run, runId, resolveProjectContext, releaseMemory } = params;
  const sideGitDir =
    contexts.get(runId)?.input.sideGitDir ??
    (run ? resolveProjectContext?.(run.projectKey)?.sideGitDir : undefined);
  if (sideGitDir) {
    try {
      await pkgMod.cleanupCollaborationSnapshotRefs({ sideGitDir, runId });
    } catch {
      /* 忽略清理异常。 */
    }
  }
  if (releaseMemory) {
    contexts.delete(runId);
    cancelGens.delete(runId);
  }
}

/** 执行固定快照多审查循环并汇总共识与分歧（从 `review-runner.ts` 拆出以严守行数门禁）。 */
export async function executeMultiReviewWorkflow(params: {
  readonly projectKey: string;
  readonly runId: string;
  readonly count: number;
  readonly ledger: CollaborationReviewLedger;
  readonly contexts: Map<string, CollaborationRuntimeCtx>;
  readonly resolveProjectContext?: T.CollaborationReviewServiceBaseOptions['resolveProjectContext'];
  readonly now: () => number;
  readonly secrets: (run: T.CollaborationRun) => readonly string[];
  readonly isStaleCancel: (run: T.CollaborationRun, gen: number) => boolean;
  readonly commit: (
    run: T.CollaborationRun,
    patch: Partial<T.CollaborationRun>,
    summary?: string,
  ) => T.CollaborationRun;
  readonly cleanupRefs: (run: T.CollaborationRun | undefined, release: boolean) => Promise<void>;
  readonly runAttempt: (
    run: T.CollaborationRun,
    round: number,
    attempt: number,
    phase: 'review' | 'multi_review',
    pkg: T.CollaborationReviewPackage,
    gen: number,
  ) => Promise<
    | { readonly cancelled: true; readonly run: T.CollaborationRun }
    | {
        readonly cancelled: false;
        readonly ok: true;
        readonly report: T.CollaborationReviewReport;
        readonly record: T.CollaborationRoundRecord;
      }
    | {
        readonly cancelled: false;
        readonly ok: false;
        readonly status: 'report_invalid' | 'review_failed';
        readonly reason: T.CollaborationRoundFailureReason;
        readonly record: T.CollaborationRoundRecord;
      }
  >;
}): Promise<T.CollaborationRun> {
  const { projectKey: p, runId: id, count, ledger } = params;
  const initial = ledger.readRun(p, id)!;
  const gen = initial.cancelGeneration;
  let pkg: T.CollaborationReviewPackage;
  try {
    pkg = await buildRunReviewPackage(params.contexts, initial, params.resolveProjectContext);
  } catch (err) {
    const safeReason = redactText(
      err instanceof Error ? err.message : 'Multi-review package build failed',
      params.secrets(initial),
    ).slice(0, 400);
    return ledger.withRunLock(id, async () => {
      const latest = ledger.readRun(p, id);
      if (!latest || params.isStaleCancel(latest, gen)) return latest ?? initial;
      const done = params.commit(
        latest,
        {
          status: 'review_failed',
          phase: 'multi_review',
          pendingAction: 'retry_or_abort_round',
          pendingReason: safeReason,
        },
        safeReason,
      );
      await params.cleanupRefs(done, true);
      return done;
    });
  }
  const reports: Array<{ readonly index: number; readonly report: T.CollaborationReviewReport }> =
    [];
  const records: T.CollaborationRoundRecord[] = [];
  let failedCount = 0;
  for (let i = 1; i <= count; i++) {
    const cur = ledger.readRun(p, id);
    if (!cur || params.isStaleCancel(cur, gen)) return cur ?? initial;
    const res = await params.runAttempt(cur, i, 1, 'multi_review', pkg, gen);
    if (res.cancelled) return res.run;
    records.push(res.record);
    if (res.ok) reports.push({ index: i, report: res.report });
    else failedCount += 1;
  }
  return ledger.withRunLock(id, async () => {
    const latest = ledger.readRun(p, id);
    if (!latest || params.isStaleCancel(latest, gen)) return latest ?? initial;
    const patch = parser.computeMultiReviewSettlementPatch(
      latest,
      count,
      reports,
      records,
      failedCount,
      params.now(),
    );
    const done = params.commit(latest, patch);
    if (isTerminalCollaborationStatus(done.status)) await params.cleanupRefs(done, true);
    return done;
  });
}

const CLEAR_PENDING = { pendingAction: undefined, pendingReason: undefined } as const;
const canFixStatus = (s: T.CollaborationRunStatus) =>
  s === 'awaiting_fix_confirmation' ||
  s === 'awaiting_confirmation' ||
  s === 'awaiting_user_decision' ||
  s === 'snapshot_stale';

/** 执行单轮受控回传修复与快照一致性校验（从 `review-runner.ts` 拆出以严守行数门禁）。 */
export async function executeFixCycleWorkflow(params: {
  readonly projectKey: string;
  readonly runId: string;
  readonly refresh: boolean;
  readonly selectedIds?: readonly string[];
  readonly resumeGuard?: {
    readonly expectedVersion: number;
    readonly findingDispositions?: readonly T.UserFindingDispositionUpdate[];
  };
  readonly ledger: CollaborationReviewLedger;
  readonly contexts: Map<string, CollaborationRuntimeCtx>;
  readonly cancelGens: Map<string, number>;
  readonly opts: T.CollaborationReviewServiceBaseOptions;
  readonly captureTree: T.LiveTreeCapturer;
  readonly secrets: (run: T.CollaborationRun) => readonly string[];
  readonly makeStep: (
    run: T.CollaborationRun,
    round: number,
    phase: T.CollaborationPhase,
  ) => LedgerStepKeyInput;
  readonly commit: (
    run: T.CollaborationRun,
    patch: Partial<T.CollaborationRun>,
    summary?: string,
  ) => T.CollaborationRun;
  readonly outcome: (
    step: LedgerStepKeyInput,
    status: NonNullable<T.CollaborationLedgerEntry['outcomeStatus']>,
    reason?: string,
  ) => void;
  readonly isStaleCancel: (run: T.CollaborationRun, gen: number) => boolean;
  readonly runWithAbort: <R>(id: string, fn: (signal: AbortSignal) => Promise<R>) => Promise<R>;
}): Promise<{ readonly run: T.CollaborationRun; readonly proceed: boolean }> {
  const { projectKey: p, runId: id, refresh, selectedIds, resumeGuard, ledger, opts } = params;
  const dispatchFix = opts.dispatchFix;
  if (!dispatchFix) throw badCollaborationState('Fix dispatcher not configured');
  const prep = await ledger.withRunLock(id, async () => {
    let run = resumeGuard
      ? ledger.requireActiveVersion(p, id, resumeGuard.expectedVersion)
      : ledger.readRun(p, id);
    if (!run || isTerminalCollaborationStatus(run.status))
      return { stop: true as const, run: run! };
    if (!canFixStatus(run.status) || run.validRoundsCompleted >= run.maxRounds) {
      if (resumeGuard) throw badCollaborationState(`send_fix not allowed: ${run.status}`);
      return { stop: true as const, run };
    }
    if (resumeGuard?.findingDispositions?.length) {
      run = {
        ...run,
        findings: parser.applyUserFindingDispositions(
          run.findings,
          resumeGuard.findingDispositions,
          params.secrets(run),
        ),
      };
    }
    const gctx = extractGitCtx(params.contexts, run, opts.resolveProjectContext);
    if (gctx && run.latestSnapshotTree) {
      const live = await params.captureTree({ ...gctx, persistIndex: false });
      if (live.treeOid !== run.latestSnapshotTree) {
        if (!refresh) {
          const stale = {
            findings: run.findings,
            status: 'snapshot_stale' as const,
            pendingAction: 'resolve_stale_snapshot' as const,
            pendingReason: 'workspace_modified_after_review',
          };
          return { stop: true as const, run: params.commit(run, stale, 'snapshot_stale') };
        }
        gctx.ctx.skipped = live.skippedUntrackedFiles;
        run = { ...run, latestSnapshotTree: live.treeOid };
      }
    }
    const allow = selectedIds ? new Set(selectedIds) : undefined;
    const selected = run.findings.filter(
      (f) =>
        f.disposition !== 'dismissed_by_user' &&
        f.disposition !== 'verified' &&
        (!allow || allow.has(f.id)),
    );
    const gen = Math.max(run.cancelGeneration, params.cancelGens.get(id) ?? 0);
    const step = params.makeStep(run, run.validRoundsCompleted, 'dispatch_fix');
    ledger.recordIntent(step);
    const fixing = params.commit(run, {
      findings: run.findings,
      latestSnapshotTree: run.latestSnapshotTree,
      status: 'fixing',
      phase: 'dispatch_fix',
      ...CLEAR_PENDING,
    });
    return { stop: false as const, run: fixing, selected, gen, step };
  });
  if (prep.stop) return { run: prep.run, proceed: false };
  const { run } = prep;
  await auditFixDispatched(opts.eventLogger, run, prep.selected.length);
  const beforeDispatch = ledger.readRun(p, id);
  if (!beforeDispatch || params.isStaleCancel(beforeDispatch, prep.gen)) {
    params.outcome(prep.step, 'cancelled', 'cancelled_before_fix_dispatch');
    return { run: beforeDispatch ?? run, proceed: false };
  }
  let out: T.CollaborationFixOutcome;
  try {
    const req = {
      run,
      round: run.validRoundsCompleted,
      selectedFindings: prep.selected,
      baselineTree: run.baselineTree,
      snapshotTree: run.latestSnapshotTree,
      refreshedToLatestTree: refresh,
    };
    out = await params.runWithAbort(id, (signal) =>
      (params.cancelGens.get(id) ?? 0) > prep.gen
        ? Promise.resolve({ status: 'failed' as const, reason: 'cancelled' })
        : dispatchFix({ ...req, signal }),
    );
  } catch (err) {
    out = { status: 'failed', reason: err instanceof Error ? err.message : 'Fix threw' };
  }
  return ledger.withRunLock(id, async () => {
    const latest = ledger.readRun(p, id);
    if (!latest || params.isStaleCancel(latest, prep.gen)) {
      params.outcome(prep.step, 'cancelled', 'late_fix_dropped');
      return { run: latest ?? run, proceed: false };
    }
    const secrets = params.secrets(latest);
    if (out.status !== 'completed' || out.userInterrupted) {
      const rawReason =
        out.status === 'completed' ? 'user_interrupted' : (out.reason ?? out.status);
      const safeReason = redactText(rawReason, secrets).slice(0, 400);
      params.outcome(prep.step, 'failed', safeReason);
      const paused = {
        status: 'awaiting_fix_confirmation' as const,
        pendingAction: 'confirm_fix' as const,
        pendingReason: safeReason,
      };
      return { run: params.commit(latest, paused, safeReason), proceed: false };
    }
    try {
      const next = await captureAndAnchorSnapshot({
        contexts: params.contexts,
        run: latest,
        round: latest.validRoundsCompleted + 1,
        captureTree: params.captureTree,
        resolveProjectContext: opts.resolveProjectContext,
        treeOverride: out.newSnapshotTree,
        skipOverride: out.skippedUntrackedFiles,
      });
      const findings = parser.applyMainAgentFindingUpdates(
        latest.findings,
        out.findingUpdates ?? [],
      );
      const ctx = params.contexts.get(id);
      if (ctx && out.checks) ctx.checks = out.checks;
      params.outcome(prep.step, 'succeeded');
      const patch: Partial<T.CollaborationRun> = {
        status: 'pending',
        phase: 'review',
        findings,
        ...(next.tree ? { latestSnapshotTree: next.tree } : {}),
        snapshotRefs: next.refs,
      };
      return { run: params.commit(latest, patch), proceed: true };
    } catch (err) {
      const safeReason = redactText(
        err instanceof Error ? err.message : 'Post-fix capture failed',
        secrets,
      ).slice(0, 400);
      params.outcome(prep.step, 'failed', safeReason);
      const paused = {
        status: 'awaiting_fix_confirmation' as const,
        pendingAction: 'confirm_fix' as const,
        pendingReason: safeReason,
      };
      return { run: params.commit(latest, paused, safeReason), proceed: false };
    }
  });
}
