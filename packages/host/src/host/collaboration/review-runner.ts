/**
 * @fileoverview `CollaborationReviewService` —— Host 多 Agent 有界协作审查状态机与编排引擎。
 *
 * 核心不变量：最多 3 轮（3 审 2 修，第 3 轮仅终审复核）；每轮独立上下文；无效/截断/超时/沙箱违规
 * 不扣有效轮次；回传修复前锁内校验快照一致性并支持过期双出口；乐观锁与取消代次防并发/迟到污染。
 */

import { randomUUID } from 'node:crypto';
import { redactText } from '../redaction.js';
import {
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
import {
  type CollaborationRuntimeCtx,
  badCollaborationState as badState,
  buildRunReviewPackage,
  captureAndAnchorSnapshot,
  cleanupRunRefsAndMemory,
  executeFixCycleWorkflow,
  executeMultiReviewWorkflow,
  resolveOrRebuildRuntimeCtx,
} from './review-runner-helpers.js';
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

const CLEAR = { pendingAction: undefined, pendingReason: undefined } as const;
const canRereview = (s: T.CollaborationRunStatus) =>
  s === 'snapshot_stale' || s === 'awaiting_fix_confirmation' || s === 'awaiting_confirmation';

/** Host 多 Agent 协作审查状态机服务（单 run 队列串行化 + 取消代次防迟到事件污染）。 */
export class CollaborationReviewService {
  readonly ledger: CollaborationReviewLedger;
  private readonly opts: CollaborationReviewServiceOptions;
  private readonly now: () => number;
  private readonly createRunId: () => string;
  private readonly captureTree: T.LiveTreeCapturer;
  private readonly contexts = new Map<string, CollaborationRuntimeCtx>();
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
    this.contexts.set(runId, { input, skipped: snap.skipped, checks: input.checks });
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
      const findings = parser.applyUserFindingDispositions(
        run.findings,
        updates,
        this.secrets(run),
      );
      if (run.status === 'awaiting_user_decision' && !findings.some((f) => f.disputed)) {
        if (run.validRoundsCompleted >= run.maxRounds) {
          const blockers = parser.countOpenBlockingFindings(findings);
          const finalStatus = blockers === 0 ? 'approved' : 'completed_with_findings';
          const done = this.commit(run, { ...this.endPatch(finalStatus), findings });
          await this.cleanupRefs(done, true);
          return done;
        }
        return this.commit(run, {
          findings,
          status: 'awaiting_fix_confirmation',
          pendingAction: 'confirm_fix',
          pendingReason: undefined,
        });
      }
      return this.commit(run, { findings });
    });
  }

  /** 带乐观锁 `expectedVersion` 的恢复、重试、快照过期双出口与回传修复入口（原子防重入）。 */
  async resumeRun(input: T.ResumeCollaborationRunInput): Promise<T.CollaborationRun> {
    const {
      projectKey: p,
      runId: id,
      expectedVersion: v,
      action,
      findingDispositions,
      selectedFindingIds,
    } = input;

    if (action === 'accept_and_finish') {
      return this.lock(id, async () => {
        const cur = this.ledger.requireActiveVersion(p, id, v);
        const findings = findingDispositions?.length
          ? parser.applyUserFindingDispositions(
              cur.findings,
              findingDispositions,
              this.secrets(cur),
            )
          : cur.findings;
        const done = this.commit(cur, { ...this.endPatch('completed_with_findings'), findings });
        await this.cleanupRefs(done, true);
        return done;
      });
    }

    if (action === 'retry_invalid_round' || action === 're_review_latest_tree') {
      const prep = await this.lock(id, async () => {
        let cur = this.ledger.requireActiveVersion(p, id, v);
        if (cur.mode === 'fixed_snapshot_multi_review') {
          throw badState(`${action} not allowed for fixed_snapshot_multi_review`);
        }
        const ctx = resolveOrRebuildRuntimeCtx(this.contexts, cur, this.opts.resolveProjectContext);
        if (!ctx) throw badState('Missing run runtime context');
        if (findingDispositions?.length) {
          cur = {
            ...cur,
            findings: parser.applyUserFindingDispositions(
              cur.findings,
              findingDispositions,
              this.secrets(cur),
            ),
          };
        }
        let round: number;
        let attempt: number;
        let nextTreePatch: Partial<T.CollaborationRun> = {};
        if (action === 'retry_invalid_round') {
          if (cur.status !== 'report_invalid' && cur.status !== 'review_failed') {
            throw badState(`Retry invalid: ${cur.status}`);
          }
          round = cur.currentRound;
          attempt = cur.currentAttempt + 1;
        } else {
          if (!canRereview(cur.status)) throw badState(`Re-review invalid: ${cur.status}`);
          round = Math.min(cur.maxRounds, cur.validRoundsCompleted + 1);
          attempt = 1;
          const next = await this.captureAndAnchor(cur, round);
          if (next.tree) {
            nextTreePatch = { latestSnapshotTree: next.tree, snapshotRefs: next.refs };
          }
        }
        const gen = Math.max(cur.cancelGeneration, this.cancelGens.get(id) ?? 0);
        const updated = this.commit(cur, {
          ...nextTreePatch,
          findings: cur.findings,
          status: 'reviewing',
          phase: 'review',
          currentRound: round,
          currentAttempt: attempt,
          ...CLEAR,
        });
        return { run: updated, gen, round, attempt };
      });
      return this.runIterativeLoop(p, id, prep.round, prep.attempt, {
        run: prep.run,
        gen: prep.gen,
      });
    }

    const fix = await this.executeFixCycle(
      p,
      id,
      action === 'send_fix_on_latest_tree',
      selectedFindingIds,
      { expectedVersion: v, findingDispositions },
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
      await this.cleanupRefs(updated, true);
      await auditReviewCancelled(this.opts.eventLogger, updated);
      return updated;
    });
  }

  private async runIterativeLoop(
    p: string,
    id: string,
    round: number,
    attempt: number,
    preTransitioned?: { readonly run: T.CollaborationRun; readonly gen: number },
  ) {
    for (let r = round, a = attempt, pre = preTransitioned; ; pre = undefined) {
      const res = await this.executeReviewRound(p, id, r, a, pre);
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
    const preCheck = this.ledger.readRun(p, id);
    if (!preCheck || this.isStaleCancel(preCheck, gen)) {
      return { cancelled: true as const, run: preCheck ?? run };
    }
    const step = this.makeStep(run, round, phase);
    this.ledger.recordIntent(step);
    let out: T.CollaborationReviewerOutcome;
    try {
      const prompt = pkgMod.renderReviewPackagePrompt(pkg, round);
      const req = { run, round, attempt, reviewPackage: pkg, prompt };
      out = await this.runWithAbort(id, (signal) =>
        (this.cancelGens.get(id) ?? 0) > gen
          ? Promise.resolve({ status: 'failed' as const, reason: 'cancelled' })
          : this.opts.runReviewer({ ...req, signal }),
      );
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
    const secrets = this.secrets(latest);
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
      const safeRaw = raw ? redactText(raw, secrets).slice(0, 4000) : undefined;
      return fail('review_failed', reason, safeRaw);
    }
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

  private async executeReviewRound(
    p: string,
    id: string,
    round: number,
    attempt: number,
    preTransitioned?: { readonly run: T.CollaborationRun; readonly gen: number },
  ) {
    const prep =
      preTransitioned ??
      (await this.lock(id, async () => {
        const run = this.ledger.readRun(p, id);
        if (!run || isTerminalCollaborationStatus(run.status)) return undefined;
        if (run.status === 'reviewing' || run.status === 'fixing') return undefined;
        const ctx = resolveOrRebuildRuntimeCtx(this.contexts, run, this.opts.resolveProjectContext);
        if (!ctx) throw badState('Missing run runtime context');
        const gen = Math.max(run.cancelGeneration, this.cancelGens.get(id) ?? 0);
        const patch: Partial<T.CollaborationRun> = {
          status: 'reviewing',
          phase: 'review',
          currentRound: round,
          currentAttempt: attempt,
          ...CLEAR,
        };
        return { run: this.commit(run, patch), gen };
      }));
    if (!prep) return this.ledger.readRun(p, id)!;

    let pkg: T.CollaborationReviewPackage;
    try {
      pkg = await buildRunReviewPackage(this.contexts, prep.run, this.opts.resolveProjectContext);
    } catch (err) {
      const msg = redactText(
        err instanceof Error ? err.message : 'Package build failed',
        this.secrets(prep.run),
      ).slice(0, 400);
      return this.lock(id, async () => {
        const latest = this.ledger.readRun(p, id);
        if (!latest || this.isStaleCancel(latest, prep.gen)) return latest ?? prep.run;
        const rec = parser.buildRoundRecord(
          round,
          attempt,
          latest.latestSnapshotTree,
          this.now(),
          this.now(),
          {
            ok: false,
            status: 'review_failed',
            reason: 'executor_error',
            openBlockingCount: parser.countOpenBlockingFindings(latest.findings),
            rawRedactedExcerpt: msg,
          },
        );
        return this.commit(
          latest,
          {
            status: 'review_failed',
            phase: 'review',
            rounds: [...latest.rounds, rec],
            pendingAction: 'retry_or_abort_round',
            pendingReason: 'executor_error',
          },
          'executor_error',
        );
      });
    }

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
      const authChecks = this.contexts.get(id)?.checks;
      const next = parser.computeCompletedRoundPatch(latest, res.report, res.record, authChecks);
      const updated = this.commit(latest, next.patch, res.report.summary);
      if (next.terminal) await this.cleanupRefs(updated, true);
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

  private executeFixCycle(
    p: string,
    id: string,
    refresh: boolean,
    selectedIds?: readonly string[],
    resumeGuard?: {
      readonly expectedVersion: number;
      readonly findingDispositions?: readonly T.UserFindingDispositionUpdate[];
    },
  ) {
    return executeFixCycleWorkflow({
      projectKey: p,
      runId: id,
      refresh,
      selectedIds,
      resumeGuard,
      ledger: this.ledger,
      contexts: this.contexts,
      cancelGens: this.cancelGens,
      opts: this.opts,
      captureTree: this.captureTree,
      secrets: (run) => this.secrets(run),
      makeStep: (run, round, phase) => this.makeStep(run, round, phase),
      commit: (run, patch, summary) => this.commit(run, patch, summary),
      outcome: (step, status, reason) => this.outcome(step, status, reason),
      isStaleCancel: (run, gen) => this.isStaleCancel(run, gen),
      runWithAbort: (runId, fn) => this.runWithAbort(runId, fn),
    });
  }

  private runMultiReview(p: string, id: string, count: number) {
    return executeMultiReviewWorkflow({
      projectKey: p,
      runId: id,
      count,
      ledger: this.ledger,
      contexts: this.contexts,
      resolveProjectContext: this.opts.resolveProjectContext,
      now: this.now,
      secrets: (run) => this.secrets(run),
      isStaleCancel: (run, gen) => this.isStaleCancel(run, gen),
      commit: (run, patch, summary) => this.commit(run, patch, summary),
      cleanupRefs: (run, release) => this.cleanupRefs(run, release),
      runAttempt: (run, round, attempt, phase, pkg, gen) =>
        this.runReviewerAttempt(run, round, attempt, phase, pkg, gen),
    });
  }

  private captureAndAnchor(
    run: T.CollaborationRun,
    round: number,
    treeOverride?: string,
    skipOverride?: readonly string[],
  ) {
    return captureAndAnchorSnapshot({
      contexts: this.contexts,
      run,
      round,
      captureTree: this.captureTree,
      resolveProjectContext: this.opts.resolveProjectContext,
      treeOverride,
      skipOverride,
    });
  }

  private lock = <R>(id: string, fn: () => Promise<R>) => this.ledger.withRunLock(id, fn);
  private secrets(run: T.CollaborationRun): readonly string[] {
    return (
      this.contexts.get(run.runId)?.input.knownSecrets ??
      this.opts.resolveProjectContext?.(run.projectKey)?.knownSecrets ??
      []
    );
  }
  private makeStep(
    run: T.CollaborationRun,
    round: number,
    phase: T.CollaborationPhase,
  ): LedgerStepKeyInput {
    const snapshotId = run.latestSnapshotTree ?? `advisory-${phase}-r${round}`;
    return { projectKey: run.projectKey, runId: run.runId, round, phase, snapshotId };
  }
  private endPatch(
    status: 'approved' | 'cancelled' | 'completed_with_findings',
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
  private cleanupRefs(run: T.CollaborationRun | undefined, releaseMemory: boolean) {
    return cleanupRunRefsAndMemory({
      contexts: this.contexts,
      cancelGens: this.cancelGens,
      run,
      runId: run?.runId ?? '',
      resolveProjectContext: this.opts.resolveProjectContext,
      releaseMemory,
    });
  }
  private isStaleCancel(run: T.CollaborationRun, gen: number) {
    return (
      run.status === 'cancelled' ||
      run.cancelGeneration !== gen ||
      (this.cancelGens.get(run.runId) ?? 0) > gen
    );
  }
}
