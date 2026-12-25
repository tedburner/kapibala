/**
 * @fileoverview `CollaborationReviewService` —— Host 多 Agent 有界协作审查状态机与编排引擎。
 *
 * 核心不变量：最多 3 轮（3 审 2 修，第 3 轮仅终审复核）；每轮独立上下文；无效/截断/超时/沙箱违规
 * 不扣有效轮次；回传修复前锁内校验快照一致性并支持过期双出口；乐观锁与取消代次防并发/迟到污染。
 */

import { randomUUID } from 'node:crypto';
import {
  auditFixDispatched,
  auditReviewCancelled,
  auditReviewStarted,
  auditRoundCompleted,
  auditSandboxViolation,
} from './review-audit.js';
import {
  CollaborationReviewLedger,
  type LedgerStepKeyInput,
  type ReadRoundReportOptions,
} from './review-ledger.js';
import * as pkgMod from './review-package.js';
import * as parser from './review-parser.js';
import type * as T from './review-types.js';
import {
  CollaborationError,
  DEFAULT_MULTI_REVIEW_COUNT,
  createInitialCollaborationRun,
  isTerminalCollaborationStatus,
} from './review-types.js';

/** `CollaborationReviewService` 构造配置（支持注入持久化账本与审查/修复替身）。 */
export interface CollaborationReviewServiceOptions extends T.CollaborationReviewServiceBaseOptions {
  readonly ledger?: CollaborationReviewLedger;
}

interface RunCtx {
  readonly input: T.StartCollaborationRunInput;
  skipped: readonly string[];
}

const CLEAR = { pendingAction: undefined, pendingReason: undefined } as const;
const badState = (m: string) => new CollaborationError('COLLABORATION_INVALID_STATE', m);
const canFix = (s: T.CollaborationRunStatus) =>
  s === 'awaiting_fix_confirmation' ||
  s === 'awaiting_confirmation' ||
  s === 'awaiting_user_decision' ||
  s === 'snapshot_stale';
const canRereview = (s: T.CollaborationRunStatus) =>
  s === 'snapshot_stale' || s === 'awaiting_fix_confirmation' || s === 'awaiting_confirmation';

/** Host 多 Agent 协作审查状态机服务（单 run 队列串行化 + 取消代次防迟到事件污染）。 */
export class CollaborationReviewService {
  readonly ledger: CollaborationReviewLedger;
  private readonly opts: CollaborationReviewServiceOptions;
  private readonly now: () => number;
  private readonly createRunId: () => string;
  private readonly captureTree: T.LiveTreeCapturer;
  private readonly contexts = new Map<string, RunCtx>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly cancelGens = new Map<string, number>();

  constructor(options: CollaborationReviewServiceOptions) {
    this.opts = options;
    this.now = options.now ?? Date.now;
    this.createRunId = options.createRunId ?? (() => `collab-${randomUUID().slice(0, 12)}`);
    this.ledger =
      options.ledger ?? new CollaborationReviewLedger({ homeDir: options.homeDir, now: this.now });
    this.captureTree =
      options.captureLiveTree ??
      ((i) => pkgMod.captureCollaborationSnapshot({ ...i, homeDir: options.homeDir }));
  }

  /** 启动崩溃对账：未闭环 `intent` 统一转入 `awaiting_confirmation`，严禁自动重放修复。 */
  reconcileOnStartup(projectKey?: string) {
    const res = this.ledger.reconcileOnStartup({ projectKey });
    for (const r of res.reconciledRuns) {
      this.opts.onUpdate?.(this.ledger.toUpdateEvent(r, 'reconciled_on_startup'));
    }
    return res;
  }

  /** 读取单条协作运行记录。 */
  getRun = (p: string, id: string) => this.ledger.readRun(p, id);
  /** 按轮次与分页游标读取脱敏审查报告。 */
  getRoundReport = (p: string, id: string, r: number, o?: ReadRoundReportOptions) =>
    this.ledger.readRoundReport(p, id, r, o);

  /** 发起协作审查（支持默认最多 3 轮迭代审查或固定快照独立多次检查）。 */
  async startRun(input: T.StartCollaborationRunInput): Promise<T.CollaborationRun> {
    const runId = this.createRunId();
    const snap = await pkgMod.prepareInitialCollaborationSnapshots(runId, input, this.captureTree);
    this.contexts.set(runId, { input, skipped: snap.skipped });
    const run = createInitialCollaborationRun({
      runId,
      input,
      baselineTree: snap.baselineTree,
      snapshotTree: snap.snapshotTree,
      snapshotRefs: snap.refs,
      now: this.now(),
    });
    this.ledger.saveRun(run);
    this.opts.onUpdate?.(this.ledger.toUpdateEvent(run));
    await auditReviewStarted(this.opts.eventLogger, run, input.target.kind);
    const n = run.multiReviewCount ?? DEFAULT_MULTI_REVIEW_COUNT;
    return run.mode === 'fixed_snapshot_multi_review'
      ? this.runMultiReview(run.projectKey, runId, n)
      : this.runIterativeLoop(run.projectKey, runId, 1, 1);
  }

  /** 固定同一快照执行 N 个独立全新审查上下文并汇总共识与分歧。 */
  fixedSnapshotMultiReview(input: Omit<T.StartCollaborationRunInput, 'mode' | 'autoFix'>) {
    const n = input.multiReviewCount ?? DEFAULT_MULTI_REVIEW_COUNT;
    return this.startRun({
      ...input,
      mode: 'fixed_snapshot_multi_review',
      autoFix: false,
      multiReviewCount: n,
    });
  }

  /** 在 Diff 行内卡片或审查摘要上批量更新问题采纳/驳回状态（校验乐观锁 `expectedVersion`）。 */
  updateFindingDispositions(input: T.UpdateFindingDispositionsInput) {
    const { projectKey: p, runId: id, expectedVersion: v, updates } = input;
    return this.lock(id, async () => {
      const run = this.ledger.requireActiveVersion(p, id, v);
      const findings = parser.applyUserFindingDispositions(run.findings, updates, this.secrets(id));
      const ok = run.status === 'awaiting_user_decision' && !findings.some((f) => f.disputed);
      const status = ok ? 'awaiting_fix_confirmation' : run.status;
      const pendingAction = ok ? 'confirm_fix' : run.pendingAction;
      return this.commit(run, { findings, status, pendingAction });
    });
  }

  /** 带乐观锁 `expectedVersion` 的恢复、重试、快照过期双出口与回传修复入口。 */
  async resumeRun(input: T.ResumeCollaborationRunInput): Promise<T.CollaborationRun> {
    const {
      projectKey: p,
      runId: id,
      expectedVersion: v,
      action,
      findingDispositions,
      selectedFindingIds,
    } = input;
    const run = await this.lock(id, async () => {
      const cur = this.ledger.requireActiveVersion(p, id, v);
      if (!findingDispositions?.length) return cur;
      const findings = parser.applyUserFindingDispositions(
        cur.findings,
        findingDispositions,
        this.secrets(id),
      );
      return this.commit(cur, { findings });
    });
    if (action === 'accept_and_finish') {
      return this.lock(id, async () => {
        const done = this.commit(
          this.ledger.readRun(p, id)!,
          this.endPatch('completed_with_findings'),
        );
        await this.cleanupRefs(id);
        return done;
      });
    }
    if (action === 'retry_invalid_round') {
      if (run.status !== 'report_invalid' && run.status !== 'review_failed')
        throw badState(`Retry invalid: ${run.status}`);
      return this.runIterativeLoop(p, id, run.currentRound, run.currentAttempt + 1);
    }
    if (action === 're_review_latest_tree') {
      if (!canRereview(run.status)) throw badState(`Re-review invalid: ${run.status}`);
      const nextRound = Math.min(run.maxRounds, run.validRoundsCompleted + 1);
      await this.lock(id, async () => {
        const latest = this.ledger.readRun(p, id);
        const next = latest ? await this.captureAndAnchor(latest, nextRound) : undefined;
        if (latest && next?.tree)
          this.commit(latest, { latestSnapshotTree: next.tree, snapshotRefs: next.refs });
      });
      return this.runIterativeLoop(p, id, nextRound, 1);
    }
    if (!canFix(run.status) || run.validRoundsCompleted >= run.maxRounds)
      throw badState(`${action} not allowed`);
    const fix = await this.executeFixCycle(
      p,
      id,
      action === 'send_fix_on_latest_tree',
      selectedFindingIds,
    );
    return fix.proceed
      ? this.runIterativeLoop(p, id, fix.run.validRoundsCompleted + 1, 1)
      : fix.run;
  }

  /** 幂等取消协作审查：立即递增取消代次并中止执行器，保留已完成轮次证据并清理防 GC 引用。 */
  async cancelRun(p: string, id: string): Promise<T.CollaborationRun> {
    const gen = (this.cancelGens.get(id) ?? 0) + 1;
    this.cancelGens.set(id, gen);
    this.controllers.get(id)?.abort();
    return this.lock(id, async () => {
      const run = this.ledger.readRun(p, id);
      if (!run) throw new CollaborationError('COLLABORATION_RUN_NOT_FOUND', `Run ${id} not found`);
      if (run.status === 'cancelled') return run;
      const cancelGen = Math.max(run.cancelGeneration + 1, gen);
      this.cancelGens.set(id, cancelGen);
      const updated = this.commit(run, this.endPatch('cancelled', cancelGen), 'cancelled');
      await this.cleanupRefs(id);
      await auditReviewCancelled(this.opts.eventLogger, updated);
      return updated;
    });
  }

  private async runIterativeLoop(p: string, id: string, round: number, attempt: number) {
    for (let r = round, a = attempt; ; ) {
      const res = await this.executeReviewRound(p, id, r, a);
      const auto =
        res.status === 'awaiting_fix_confirmation' &&
        res.autoFix &&
        Boolean(this.opts.dispatchFix) &&
        res.validRoundsCompleted < res.maxRounds;
      if (!auto) return res;
      const fix = await this.executeFixCycle(p, id, false);
      if (!fix.proceed) return fix.run;
      r = fix.run.validRoundsCompleted + 1;
      a = 1;
    }
  }

  private async runWithAbort<R>(id: string, fn: (signal: AbortSignal) => Promise<R>): Promise<R> {
    const ctl = new AbortController();
    this.controllers.set(id, ctl);
    try {
      return await fn(ctl.signal);
    } finally {
      if (this.controllers.get(id) === ctl) this.controllers.delete(id);
    }
  }

  private async runReviewerAttempt(
    run: T.CollaborationRun,
    round: number,
    attempt: number,
    phase: 'review' | 'multi_review',
    pkg: T.CollaborationReviewPackage,
    gen: number,
  ) {
    const start = this.now();
    const { projectKey: p, runId: id } = run;
    const step = this.makeStep(run, round, phase);
    this.ledger.recordIntent(step);
    let out: T.CollaborationReviewerOutcome;
    try {
      const prompt = pkgMod.renderReviewPackagePrompt(pkg, round);
      const req = { run, round, attempt, reviewPackage: pkg, prompt };
      out = await this.runWithAbort(id, (signal) => this.opts.runReviewer({ ...req, signal }));
    } catch (err) {
      out = { status: 'failed', reason: err instanceof Error ? err.message : 'Reviewer threw' };
    }
    const latest = this.ledger.readRun(p, id);
    if (!latest || this.isStaleCancel(latest, gen)) {
      this.outcome(step, 'cancelled', 'late_review_dropped');
      return { cancelled: true as const, run: latest ?? run };
    }
    const end = this.now();
    const tree = latest.latestSnapshotTree;
    const fail = (
      status: 'report_invalid' | 'review_failed',
      reason: T.CollaborationRoundFailureReason,
      raw?: string,
    ) => {
      this.outcome(step, 'failed', reason);
      const blockers = phase === 'review' ? parser.countOpenBlockingFindings(latest.findings) : 0;
      const d = {
        ok: false as const,
        status,
        reason,
        openBlockingCount: blockers,
        rawRedactedExcerpt: raw,
      };
      const record = parser.buildRoundRecord(round, attempt, tree, start, end, d);
      return { cancelled: false as const, ok: false as const, status, reason, record };
    };
    if (out.status !== 'completed') {
      const reason: T.CollaborationRoundFailureReason =
        out.status === 'failed' ? 'executor_error' : out.status;
      const raw = out.rawOutput ?? ('reason' in out ? out.reason : undefined);
      return fail('review_failed', reason, raw?.slice(0, 4000));
    }
    const secrets = this.secrets(id);
    const parseOpts = {
      knownSecrets: secrets,
      defaultCoverageGaps: pkg.coverageGaps,
      round,
      outputTruncated: out.truncated,
    };
    const parsed = parser.parseReviewReport(out.rawOutput, parseOpts);
    if (!parsed.ok) return fail('report_invalid', parsed.reason, parsed.rawRedacted);
    const reportFile = this.ledger.writeRoundReport(p, id, round, parsed.report, secrets);
    this.outcome(step, 'succeeded');
    const d = { ok: true as const, reportFile, report: parsed.report, durationMs: out.durationMs };
    const record = parser.buildRoundRecord(round, attempt, tree, start, end, d);
    return { cancelled: false as const, ok: true as const, report: parsed.report, record };
  }

  private async executeReviewRound(p: string, id: string, round: number, attempt: number) {
    const prep = await this.lock(id, async () => {
      const run = this.ledger.readRun(p, id);
      if (!run || isTerminalCollaborationStatus(run.status)) return undefined;
      const gen = Math.max(run.cancelGeneration, this.cancelGens.get(id) ?? 0);
      const patch: Partial<T.CollaborationRun> = {
        status: 'reviewing',
        phase: 'review',
        currentRound: round,
        currentAttempt: attempt,
        ...CLEAR,
      };
      return { run: this.commit(run, patch), gen };
    });
    if (!prep) return this.ledger.readRun(p, id)!;
    const pkg = await this.buildPkg(prep.run);
    const res = await this.runReviewerAttempt(prep.run, round, attempt, 'review', pkg, prep.gen);
    if (res.cancelled) return res.run;
    return this.lock(id, async () => {
      const latest = this.ledger.readRun(p, id);
      if (!latest || this.isStaleCancel(latest, prep.gen)) return latest ?? prep.run;
      if (!res.ok) {
        const phase = res.status === 'report_invalid' ? 'parse_report' : 'review';
        const patch: Partial<T.CollaborationRun> = {
          status: res.status,
          phase,
          rounds: [...latest.rounds, res.record],
          pendingAction: 'retry_or_abort_round',
          pendingReason: res.reason,
        };
        const failed = this.commit(latest, patch, res.reason);
        if (res.reason === 'sandbox_violation') {
          await auditSandboxViolation(
            this.opts.eventLogger,
            failed,
            round,
            attempt,
            res.reason,
            res.status,
          );
        }
        return failed;
      }
      const next = parser.computeCompletedRoundPatch(latest, res.report, res.record);
      const updated = this.commit(latest, next.patch, res.report.summary);
      if (next.terminal) await this.cleanupRefs(id);
      const af = {
        step: round,
        attempt,
        status: updated.status,
        count: res.report.findings.length,
        durationMs: next.roundRecord.durationMs ?? 0,
      };
      await auditRoundCompleted(this.opts.eventLogger, updated, af);
      return updated;
    });
  }

  private async executeFixCycle(
    p: string,
    id: string,
    refresh: boolean,
    selectedIds?: readonly string[],
  ) {
    const dispatchFix = this.opts.dispatchFix;
    if (!dispatchFix) throw badState('Fix dispatcher not configured');
    const prep = await this.lock(id, async () => {
      let run = this.ledger.readRun(p, id);
      if (!run || isTerminalCollaborationStatus(run.status))
        return { stop: true as const, run: run! };
      const gctx = this.gitCtx(run);
      if (gctx && run.latestSnapshotTree) {
        const live = await this.captureTree({ ...gctx, persistIndex: false });
        if (live.treeOid !== run.latestSnapshotTree) {
          if (!refresh) {
            const stale = {
              status: 'snapshot_stale' as const,
              pendingAction: 'resolve_stale_snapshot' as const,
              pendingReason: 'workspace_modified_after_review',
            };
            return { stop: true as const, run: this.commit(run, stale, 'snapshot_stale') };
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
      const gen = Math.max(run.cancelGeneration, this.cancelGens.get(id) ?? 0);
      const step = this.makeStep(run, run.validRoundsCompleted, 'dispatch_fix');
      this.ledger.recordIntent(step);
      const fixing = this.commit(run, { status: 'fixing', phase: 'dispatch_fix', ...CLEAR });
      return { stop: false as const, run: fixing, selected, gen, step };
    });
    if (prep.stop) return { run: prep.run, proceed: false };
    const { run } = prep;
    await auditFixDispatched(this.opts.eventLogger, run, prep.selected.length);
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
      out = await this.runWithAbort(id, (signal) => dispatchFix({ ...req, signal }));
    } catch (err) {
      out = { status: 'failed', reason: err instanceof Error ? err.message : 'Fix threw' };
    }
    return this.lock(id, async () => {
      const latest = this.ledger.readRun(p, id);
      if (!latest || this.isStaleCancel(latest, prep.gen)) {
        this.outcome(prep.step, 'cancelled', 'late_fix_dropped');
        return { run: latest ?? run, proceed: false };
      }
      if (out.status !== 'completed' || out.userInterrupted) {
        const reason = out.status === 'completed' ? 'user_interrupted' : (out.reason ?? out.status);
        this.outcome(prep.step, 'failed', reason);
        const paused = {
          status: 'awaiting_fix_confirmation' as const,
          pendingAction: 'confirm_fix' as const,
          pendingReason: reason,
        };
        return { run: this.commit(latest, paused, reason), proceed: false };
      }
      const next = await this.captureAndAnchor(
        latest,
        latest.validRoundsCompleted + 1,
        out.newSnapshotTree,
        out.skippedUntrackedFiles,
      );
      const findings = parser.applyMainAgentFindingUpdates(
        latest.findings,
        out.findingUpdates ?? [],
      );
      this.outcome(prep.step, 'succeeded');
      const patch = {
        findings,
        ...(next.tree ? { latestSnapshotTree: next.tree } : {}),
        snapshotRefs: next.refs,
      };
      return { run: this.commit(latest, patch), proceed: true };
    });
  }

  private async runMultiReview(p: string, id: string, count: number) {
    const initial = this.ledger.readRun(p, id)!;
    const gen = initial.cancelGeneration;
    const pkg = await this.buildPkg(initial);
    const reports: Array<{ readonly index: number; readonly report: T.CollaborationReviewReport }> =
      [];
    const records: T.CollaborationRoundRecord[] = [];
    let failedCount = 0;
    for (let i = 1; i <= count; i++) {
      const cur = this.ledger.readRun(p, id);
      if (!cur || this.isStaleCancel(cur, gen)) return cur ?? initial;
      const res = await this.runReviewerAttempt(cur, i, 1, 'multi_review', pkg, gen);
      if (res.cancelled) return res.run;
      records.push(res.record);
      if (res.ok) reports.push({ index: i, report: res.report });
      else failedCount += 1;
    }
    return this.lock(id, async () => {
      const latest = this.ledger.readRun(p, id);
      if (!latest || this.isStaleCancel(latest, gen)) return latest ?? initial;
      const patch = parser.computeMultiReviewSettlementPatch(
        latest,
        count,
        reports,
        records,
        failedCount,
        this.now(),
      );
      const done = this.commit(latest, patch);
      await this.cleanupRefs(id);
      return done;
    });
  }

  private async captureAndAnchor(
    run: T.CollaborationRun,
    round: number,
    treeOverride?: string,
    skipOverride?: readonly string[],
  ) {
    const gctx = this.gitCtx(run);
    let tree = treeOverride ?? run.latestSnapshotTree;
    if (!treeOverride && gctx) {
      const cap = await this.captureTree({ ...gctx, persistIndex: true });
      tree = cap.treeOid;
      gctx.ctx.skipped = cap.skippedUntrackedFiles;
    } else if (skipOverride && gctx) gctx.ctx.skipped = skipOverride;
    const refs = [...run.snapshotRefs];
    const sideGitDir = this.contexts.get(run.runId)?.input.sideGitDir;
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

  private async buildPkg(run: T.CollaborationRun): Promise<T.CollaborationReviewPackage> {
    const ctx = this.contexts.get(run.runId);
    if (!ctx) throw badState('Missing run runtime context');
    const { sideGitDir, taskSummary, checks, knownSecrets } = ctx.input;
    const base = { taskSummary, checks, openFindings: run.findings, knownSecrets };
    if (run.target.kind === 'reply_advisory') {
      return pkgMod.buildAdvisoryReviewPackage({ ...base, replyText: run.target.replyText });
    }
    if (!sideGitDir || !run.baselineTree || !run.latestSnapshotTree)
      throw badState('Missing sideGitDir or snapshot OIDs');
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

  private gitCtx(run: T.CollaborationRun) {
    const ctx = this.contexts.get(run.runId);
    if (!ctx || run.target.kind === 'reply_advisory') return undefined;
    const { sideGitDir, projectRoot, executionRoot } = ctx.input;
    return sideGitDir && projectRoot && executionRoot
      ? { ctx, projectRoot, executionRoot, sideGitDir }
      : undefined;
  }

  private lock = <R>(id: string, fn: () => Promise<R>) => this.ledger.withRunLock(id, fn);
  private secrets = (id: string) => this.contexts.get(id)?.input.knownSecrets ?? [];
  private makeStep(
    run: T.CollaborationRun,
    round: number,
    phase: T.CollaborationPhase,
  ): LedgerStepKeyInput {
    const snapshotId = run.latestSnapshotTree ?? `advisory-${phase}-r${round}`;
    return { projectKey: run.projectKey, runId: run.runId, round, phase, snapshotId };
  }
  private endPatch(
    status: 'cancelled' | 'completed_with_findings',
    cancelGen?: number,
  ): Partial<T.CollaborationRun> {
    const base: Partial<T.CollaborationRun> = {
      status,
      phase: 'cleanup',
      ...CLEAR,
      completedAt: this.now(),
    };
    return cancelGen !== undefined ? { ...base, cancelGeneration: cancelGen } : base;
  }
  private commit(run: T.CollaborationRun, patch: Partial<T.CollaborationRun>, summary?: string) {
    const { run: updated, event } = this.ledger.commitTransition(run, patch, summary);
    this.opts.onUpdate?.(event);
    return updated;
  }
  private outcome(
    step: LedgerStepKeyInput,
    outcomeStatus: NonNullable<T.CollaborationLedgerEntry['outcomeStatus']>,
    reason?: string,
  ) {
    this.ledger.recordOutcome({ ...step, outcomeStatus, ...(reason ? { reason } : {}) });
  }
  private async cleanupRefs(id: string) {
    const sideGitDir = this.contexts.get(id)?.input.sideGitDir;
    if (!sideGitDir) return;
    try {
      await pkgMod.cleanupCollaborationSnapshotRefs({ sideGitDir, runId: id });
    } catch {
      /* 忽略清理异常。 */
    }
  }
  private isStaleCancel(run: T.CollaborationRun, gen: number) {
    return (
      run.status === 'cancelled' ||
      run.cancelGeneration !== gen ||
      (this.cancelGens.get(run.runId) ?? 0) > gen
    );
  }
}
