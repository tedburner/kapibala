import { randomUUID } from 'node:crypto';
import {
  type EventLogger,
  type SubagentRunnerContext,
  type SwarmClaim,
  type SwarmPlan,
  type SwarmReply,
  type SwarmState,
  claimSwarmTask,
  finishSwarmTask,
  postSwarmMessage,
  swarmPlan,
} from '@kiturone/kapibala';
import type { BoardScheduler } from '../boards/scheduler.js';
import type { FrozenBotMemberSnapshot } from '../bots/swarm.js';
import { redactCommonSecrets } from '../redaction.js';
import { withFileLockSync } from '../resource/file-lock.js';
import type { SwarmApplication } from './application.js';
import { type SwarmBudget, createBudget, runBudgetGuard } from './budget.js';
import { SwarmHistory, swarmRecordPath } from './history.js';
import type { SwarmArtifact, SwarmBaseline, SwarmIsolation } from './isolation.js';
import {
  type PreviewOptions,
  applySwarmControl,
  createPreview,
  planAutomatically,
  planBoardCard,
  type planner,
  reserveBoardCard,
  revisePreview,
  reworkBoardCard,
  syncBoardProjection,
} from './planning.js';
import {
  type SwarmCheck,
  applyStallCheck,
  checkRunning,
  claimForRepair,
  isOwnerAlive,
  repairFailure,
  verifySwarm,
} from './verification.js';

/** 每次派发只能返回一个动作，不能从模型回复推断工具执行权限。 */
export type SwarmRunner = (
  run: SwarmRecord,
  claim: SwarmClaim,
  signal: AbortSignal,
  guardProvider?: SubagentRunnerContext['guardProvider'],
) => Promise<
  SwarmReply & {
    agentId?: string;
    childSessionId?: string;
    tokens?: number;
    artifact?: SwarmArtifact;
  }
>;
/** 运行快照按父会话与分支隔离，预览和执行共用同一份已冻结的计划。 */
export interface SwarmRecord {
  version: 1 | 2;
  teamOrigin?: { teamId: string; threadId?: string; teamRevision: number };
  revision?: number;
  journal?: { seq: number; offset: number };
  id: string;
  owner?: string;
  pid?: number;
  startedAt?: number;
  state: SwarmState;
  createdAt: number;
  updatedAt: number;
  tokens: number;
  budget?: SwarmBudget;
  bindings?: PreviewOptions['bindings'];
  models?: Record<string, string>;
  modelDigest?: string;
  botSnapshots?: Record<string, FrozenBotMemberSnapshot>;
  syncPending?: boolean;
  root?: { cardId: string; revision: string; reserved?: boolean };
  agents: Record<string, string>;
  childSessions?: Record<string, string>;
  isolation?: SwarmBaseline;
  artifacts?: SwarmArtifact[];
  previewDigest?: string;
  check?: SwarmCheck;
  application?: SwarmApplication;
}
/** 一次会话分支仅有一个当前蜂群；历史快照以不可复用的运行标识存档。 */
export class SwarmService {
  private readonly file: string;
  /** 历史记录仅在当前项目、会话和分支范围内可见。 */
  readonly history: SwarmHistory;
  private readonly owner = randomUUID();
  private readonly pending = new Map<string, AbortController>();
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly listeners = new Set<(value: SwarmRecord) => void>();
  constructor(
    private readonly options: {
      homeDirectory: string;
      projectKey: string;
      sessionId: string;
      branchId: string;
      runner: SwarmRunner;
      planner?: ReturnType<typeof planner>;
      models?: (plan: SwarmPlan, bindings?: PreviewOptions['bindings']) => Record<string, string>;
      modelDigest?: (plan: SwarmPlan, bindings?: PreviewOptions['bindings']) => string | undefined;
      verifyBotSnapshot?: (snapshot: FrozenBotMemberSnapshot) => void;
      verifyTeamOrigin?: (origin: {
        teamId: string;
        threadId?: string;
        teamRevision: number;
      }) => void;
      isolation?: SwarmIsolation;
      boards?: BoardScheduler;
      logger?: EventLogger;
      now?: () => number;
    },
  ) {
    this.file = swarmRecordPath(options);
    this.history = new SwarmHistory(this.file);
    this.history.recoverEvents();
  }

  private now() {
    return this.options.now?.() ?? Date.now();
  }
  private audit(event: string, run?: SwarmRecord) {
    void this.options.logger
      ?.recordAudit({
        level: 'info',
        domain: 'host.swarm',
        event,
        sessionId: this.options.sessionId,
        fields: run
          ? { runId: run.id, status: run.state.status, count: run.state.posts.length }
          : {},
      })
      .catch(() => {});
  }
  /** 读取失败必须保留原档，防止损坏的运行被当作首次启动。 */
  snapshot(): SwarmRecord | undefined {
    return this.history.read();
  }
  /** 订阅者只获取副本；断开观察不取消任务。 */
  subscribe(fn: (run: SwarmRecord) => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
  /** 在文件锁内完成读改写，所有模型调用及 UI 回调均在锁外发生。 */
  private change(action: (prior: SwarmRecord | undefined) => SwarmRecord | undefined) {
    let priorRev: number | undefined;
    try {
      const run = withFileLockSync(this.file, () => {
        const previous = this.snapshot();
        const revision = previous?.revision ?? 0;
        priorRev = revision;
        const next = action(previous);
        if (!next) return;
        next.revision = revision + 1;
        next.updatedAt = this.now();
        syncBoardProjection(
          this.history,
          next,
          (r) => this.project(r),
          (r) => this.interrupted(r),
        );
        this.history.commit(next);
        return next;
      });
      if (run) {
        this.audit('swarm.transition', run);
        for (const listener of this.listeners) queueMicrotask(() => listener(structuredClone(run)));
      }
      return run;
    } catch (error) {
      this.audit('swarm.rejected');
      const latest = this.snapshot();
      if (latest && latest.revision !== priorRev)
        for (const listener of this.listeners)
          queueMicrotask(() => listener(structuredClone(latest)));
      throw error;
    }
  }

  /** 只读取当前项目可认领的卡片，实际派发前仍要重新校验卡片版本。 */
  planCard(
    cardId: string,
    template: 'research' | 'review' = 'research',
    expected = this.snapshot()?.id ?? null,
  ) {
    return planBoardCard(this, this.options, cardId, template, expected);
  }
  /** 将待验收蜂群根卡打回并创建保留原运行关联与验收意见的待确认后继计划。 */
  reworkCard(
    cardId: string,
    feedback: string,
    template?: 'research' | 'review',
    expected = this.snapshot()?.id ?? null,
  ) {
    return reworkBoardCard(this, this.options, cardId, feedback, template, expected);
  }
  /** 运行先落盘再投影，允许在终态投影中断或预留回执丢失后手动同步，绝不重新启动成员。 */
  syncCard(id: string) {
    const updated = this.change((run) => {
      if (!run?.root || run.id !== id) throw new Error('STALE_CARD');
      if (run.startedAt === undefined && !run.root.reserved && !run.syncPending)
        throw new Error('STALE_CARD');
      if (!run.syncPending && !(run.startedAt === undefined && run.root.reserved)) return;
      if (run.startedAt === undefined && run.root.reserved) {
        run.state.status = 'cancelled';
        run.state.reason = undefined;
      }
      run.syncPending = undefined;
      return run;
    });
    if (updated?.syncPending) throw new Error('SWARM_SYNC_REQUIRED');
  }
  private project(run: SwarmRecord, reserve = false) {
    if (!run.root) return;
    if (!this.options.boards) throw new Error('SWARM_BOARD_UNAVAILABLE');
    this.options.boards.syncSwarm({
      ...run.root,
      sessionId: this.options.sessionId,
      projectKey: this.options.projectKey,
      runId: run.id,
      status: run.state.status,
      reserve,
      result: run.state.tasks.find((t) => t.role === 'verifier')?.result,
    });
  }
  /** 只创建预览，不为未确认的任务预留执行名额。 */
  plan(
    plan: SwarmPlan,
    root?: SwarmRecord['root'],
    isolation?: SwarmBaseline,
    proposal?: PreviewOptions,
  ) {
    if (this.closed) throw new Error('SWARM_CLOSED');
    const models = this.options.models?.(plan, proposal?.bindings);
    const modelDigest = this.options.modelDigest?.(plan, proposal?.bindings);
    return this.change((prior) =>
      createPreview(
        this.history,
        prior,
        this.now(),
        plan,
        root,
        isolation,
        proposal,
        models,
        modelDigest,
      ),
    )!;
  }
  /** 更换执行预算需重新确认。此前的只读规划用量单列，不从执行预算追溯扣款。 */
  budget(id: string, tokens: number, currency?: 'CNY' | 'USD', amount?: number) {
    return revisePreview(this, id, createBudget(tokens, currency, amount));
  }
  /** 修订仅替换成员说明，保留文件授权边界、依赖和验收者身份，旧确认立即失效。 */
  revise(id: string, member: string, brief: string) {
    return revisePreview(this, id, undefined, { member, brief });
  }
  /** 只允许受信任宿主为一组明确路径生成可写预览。 */
  async planParallel(goal: string, jobs: { path: string; brief: string }[], parallel: number) {
    const plan = swarmPlan(
      goal,
      'parallel',
      jobs.map((j) => j.brief),
    );
    plan.parallel = parallel;
    return this.useTeam(
      plan,
      jobs.map((j) => j.path),
      { expected: this.snapshot()?.id ?? null, tokens: 0 },
    );
  }
  /** 每次从模板创建计划都重新绑定当前项目基线。 */
  async useTeam(plan: SwarmPlan, files: string[], proposal: PreviewOptions) {
    const workers = plan.tasks.filter((t) => t.role === 'worker').map((t) => t.member);
    const baseline = files.length
      ? await this.options.isolation?.baseline(files, workers)
      : undefined;
    if (plan.template === 'parallel' && !baseline) throw new Error('SWARM_ISOLATION_REQUIRED');
    return this.plan(plan, undefined, baseline, proposal);
  }
  /** 模型只生成待确认计划；异步返回时核对原运行。 */
  auto(goal: string, expected: string | null, files: string[] = []) {
    return planAutomatically(this, goal, files, this.options, expected);
  }
  /** 显式验证已展示的组合。会话关闭时取消前台命令，受理后禁止沿用旧预览。 */
  async verify(
    id: string,
    digest: string,
    engine: string,
    file: string | string[],
    repair: 0 | 1 | 2 = 0,
  ) {
    if (this.closed || !this.options.isolation) throw new Error('SWARM_ISOLATION_REQUIRED');
    const pre = this.snapshot();
    if (pre?.id === id && pre.version === 2) this.assertModelUnchanged(pre);
    const controller = new AbortController();
    const key = randomUUID();
    this.pending.set(key, controller);
    const update = (fn: (r: SwarmRecord | undefined) => SwarmRecord) => this.change(fn);
    const files = typeof file === 'string' ? [file] : [...file];
    try {
      const isolation = this.options.isolation;
      const signal = controller.signal;
      const check = await verifySwarm(isolation, update, id, digest, engine, files, signal);
      if (repair && !this.closed) {
        const owned = (fn: Parameters<typeof update>[0]) =>
          update((r) => fn(claimForRepair(r, id, check, this.owner, this.closed, this.now())));
        if (repairFailure(this, owned, id, check, engine, files, repair)) this.pump(id);
      }
      return check;
    } finally {
      this.pending.delete(key);
    }
  }

  /** 仅展示当前已复核的组合，读取期间被替换的运行失效。 */
  async diff(id: string) {
    const run = this.snapshot();
    if (
      !run?.isolation ||
      run.id !== id ||
      run.state.status !== 'ready_for_review' ||
      !this.options.isolation
    )
      throw new Error('SWARM_REVIEW_REQUIRED');
    const result = await this.options.isolation.diff(run);
    this.change((current) => {
      if (current?.id !== id || current.application) throw new Error('STALE_PLAN');
      if (checkRunning(current, this.now())) throw new Error('SWARM_CHECK_LOCKED');
      current.previewDigest = result.artifact.digest;
      return current;
    });
    return result;
  }
  /** 一次确认仅适用于本次预览和已复核的字节，任何写入尝试都会消费预览。 */
  async apply(id: string, digest: string) {
    const pre = this.snapshot();
    if (pre?.id === id && pre.version === 2) this.assertModelUnchanged(pre);
    await this.writeReview(id, digest, false);
  }
  /** 用户明确撤销或恢复中断的应用。检查点冲突保留现场供人工处理。 */
  async undo(id: string, digest: string) {
    await this.writeReview(id, digest, true);
  }
  private async writeReview(id: string, digest: string, undo: boolean) {
    let run: SwarmRecord | undefined;
    try {
      run = await this.history.writeReview(id, digest, undo, {
        isolation: this.options.isolation,
        projectKey: this.options.projectKey,
        closed: () => this.closed,
        now: () => this.now(),
        update: (fn) =>
          this.change((cur) => {
            if (!undo && cur?.id === id && cur.version === 2) this.assertModelUnchanged(cur);
            return fn(cur);
          }),
      });
      if (undo) this.audit('swarm.reverted', run);
      else this.audit('swarm.applied', run);
    } catch (error) {
      this.audit('swarm.rejected', run);
      throw error;
    }
  }
  /** 开始需要精确的预览标识，旧确认不得批准后来替换的计划。 */
  start(id: string, createBranches = false) {
    if (this.closed) throw new Error('SWARM_CLOSED');
    this.change((run) => {
      if (
        !run ||
        run.id !== id ||
        run.startedAt !== undefined ||
        run.state.reason !== 'AWAITING_APPROVAL'
      )
        throw new Error('STALE_PLAN');
      if (
        run.state.plan.template === 'parallel' &&
        (!createBranches || !this.options.isolation || !run.isolation)
      )
        throw new Error('SWARM_ISOLATION_REQUIRED');
      this.assertModelUnchanged(run);
      reserveBoardCard(this.history, this.options, run, (r, reserve) => this.project(r, reserve));
      Object.assign(run, { startedAt: this.now(), owner: this.owner, pid: process.pid });
      run.state.status = 'running';
      run.state.reason = undefined;
      return run;
    });
    this.pump(id);
  }

  /** 其它宿主可观察快照。仅在原进程确定退出后允许人工接管，未知结果不重放。 */
  private owned(run: SwarmRecord | undefined, id: string) {
    if (!run || run.id !== id) throw new Error('STALE_PLAN');
    if (this.closed) throw new Error('SWARM_CLOSED');
    if (run.syncPending) throw new Error('SWARM_SYNC_REQUIRED');
    if (!run.owner && run.startedAt !== undefined) {
      run.owner = this.owner;
      run.pid = process.pid;
    }
    if (run.owner && run.owner !== this.owner) throw new Error('SWARM_OTHER_OWNER');
    return run;
  }

  /** 中断恢复只转换为待核实状态，调用者还需逐个确认重试。 */
  recover(id: string) {
    this.change((current) => {
      if (
        !current ||
        current.id !== id ||
        current.startedAt === undefined ||
        !current.pid ||
        ['cancelled', 'ready_for_review'].includes(current.state.status)
      )
        throw new Error('STALE_PLAN');
      if (isOwnerAlive(current.pid, current.updatedAt, this.now()))
        throw new Error('SWARM_OWNER_ALIVE');
      if (current.version === 2) this.assertModelUnchanged(current);
      current.owner = this.owner;
      current.pid = process.pid;
      this.interrupted(current);
      return current;
    });
  }

  private interrupted(run: SwarmRecord) {
    for (const task of run.state.tasks) if (task.phase === 'active') task.phase = 'failed';
    run.state.status = 'needs_user';
    run.state.reason = 'INTERRUPTED';
  }

  /** 定向补充只在当前运行消费，暂停期间不会发起模型请求。 */
  post(id: string, to: string, text: string) {
    this.change((current) => {
      const run = this.owned(current, id);
      if (run.startedAt === undefined) throw new Error('SWARM_NOT_STARTED');
      postSwarmMessage(run.state, to, redactCommonSecrets(text));
      return run;
    });
    this.pump(id);
  }

  /** 暂停只冻结新派发，停止还会撤销所有在途回合。 */
  control(id: string, action: 'pause' | 'resume' | 'stop' | 'retry', member?: string) {
    this.change((current) => {
      const run = this.owned(current, id);
      applySwarmControl(run, action, member, (r) => this.assertModelUnchanged(r));
      return run;
    });
    if (action === 'stop') this.abort();
    else this.pump(id);
  }
  private assertModelUnchanged(run: SwarmRecord) {
    if (run.version === 2) {
      if (!run.teamOrigin || !this.options.verifyTeamOrigin)
        throw new Error('SWARM_TEAM_AUTH_REQUIRED');
      this.options.verifyTeamOrigin(run.teamOrigin);
    }
    if (run.botSnapshots && this.options.verifyBotSnapshot) {
      for (const snap of Object.values(run.botSnapshots)) this.options.verifyBotSnapshot(snap);
    }
    if (!run.modelDigest || !this.options.modelDigest) return;
    if (this.options.modelDigest(run.state.plan, run.bindings) !== run.modelDigest)
      throw new Error('SWARM_MODEL_CHANGED');
  }
  private abort() {
    clearTimeout(this.timer);
    for (const controller of this.pending.values()) controller.abort();
  }
  /** 重启和切换会话时，未收到结果的尝试必须显式核对；终态运行释放执行所有权以便重启后重新授权返工。 */
  close() {
    this.closed = true;
    this.abort();
    const ended = this.change((run) => {
      if (run?.owner !== this.owner) return;
      if (!['ready_for_review', 'cancelled'].includes(run.state.status)) this.interrupted(run);
      run.owner = undefined;
      run.pid = undefined;
      return run;
    });
    if (!ended) {
      const snap = this.snapshot();
      if (snap) for (const listener of this.listeners) listener(structuredClone(snap));
    }
    this.listeners.clear();
  }
  /** 只在状态变化后推进。静默计时器不触发模型轮询，也不覆盖暂停与待审批。 */
  private pump(id: string) {
    if (this.closed) return;
    clearTimeout(this.timer);
    const claims: SwarmClaim[] = [];
    const run = this.change((current) => {
      if (current?.id !== id || current.owner !== this.owner || current.state.status !== 'running')
        return;
      if (current.version === 2) this.assertModelUnchanged(current);
      if (this.now() - current.startedAt! >= 3600000) {
        current.state.status = 'needs_user';
        current.state.reason = 'TIME_LIMIT';
        return current;
      }
      let claim = claimSwarmTask(current.state);
      while (claim) {
        claims.push(claim);
        claim = claimSwarmTask(current.state);
      }
      return current;
    });
    if (!run || run.syncPending) return;
    for (const claim of claims) void this.execute(run, claim);
    if (run.state.status === 'running' && !run.state.tasks.some((t) => t.phase === 'active')) {
      this.monitor(id, run.state.posts.length, false);
    }
  }
  /** 一轮无进展只提醒一次，下一轮仍停滞才要求人工介入。 */
  private monitor(id: string, seq: number, alerted: boolean) {
    this.timer = setTimeout(() => {
      try {
        const run = this.change((cur) =>
          applyStallCheck(cur, id, this.owner, seq, alerted, this.closed),
        );
        if (run && !alerted) this.monitor(id, run.state.posts.length, true);
      } catch {
        this.audit('swarm.rejected');
      }
    }, 60000);
    this.timer.unref();
  }

  /** 用代次屏蔽取消后的迟到结果。无效结构化回复不得变成成功。 */
  private async execute(run: SwarmRecord, claim: SwarmClaim) {
    const controller = new AbortController();
    const key = [run.id, claim.id, claim.generation].join('/');
    this.pending.set(key, controller);
    try {
      let reply: Awaited<ReturnType<SwarmRunner>>;
      try {
        const guard = run.budget
          ? runBudgetGuard(
              run.id,
              this.owner,
              controller.signal,
              () => this.closed,
              (fn) => this.change((r) => fn(r) as SwarmRecord | undefined),
            )
          : undefined;
        reply = await this.options.runner(structuredClone(run), claim, controller.signal, guard);
        reply = { ...reply, text: redactCommonSecrets(reply.text) };
        if (run.isolation && !reply.artifact) throw new Error('SWARM_MISSING_ARTIFACT');
      } catch (error) {
        const reason =
          error instanceof Error && /^SWARM_[A-Z_]+$/.test(error.message) ? error.message : '';
        reply = { kind: 'error', text: `成员执行失败，请核实后重试 ${reason}` };
      }
      if (controller.signal.aborted || this.closed) return;
      const updated = this.change((current) => {
        if (current?.id !== run.id || current.owner !== this.owner) return;
        if (current.version === 2) this.assertModelUnchanged(current);
        let accepted = true;
        try {
          if (!finishSwarmTask(current.state, claim, reply)) return;
        } catch {
          accepted = false;
          finishSwarmTask(current.state, claim, {
            kind: 'error',
            text: '成员结果格式不符合验收约定',
          });
        }
        if (accepted && reply.artifact) {
          current.artifacts ??= [];
          current.artifacts.push(reply.artifact);
        }
        if (reply.agentId) current.agents[claim.member] = reply.agentId;
        if (reply.childSessionId) {
          current.childSessions ??= {};
          current.childSessions[claim.member] = reply.childSessionId;
        }
        if (current.budget?.blocked && current.state.status === 'needs_user')
          current.state.reason = current.budget.blocked;
        current.tokens += reply.tokens ?? 0;
        return current;
      });
      if (updated) {
        this.audit('swarm.delivery', updated);
        this.pump(run.id);
      }
    } catch {
      this.audit('swarm.rejected', run);
    } finally {
      this.pending.delete(key);
    }
  }
}
