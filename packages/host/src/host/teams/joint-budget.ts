import { randomUUID } from 'node:crypto';
import {
  type ModelProfile,
  type ModelProvider,
  type Usage,
  calculateUsageCost,
} from '@kiturone/kapibala';
import {
  JOINT_LEASE_MS,
  type JointLedgerEntry,
  type TeamBudgetDay,
  dateKey,
  quoteUpperMicros,
  renewJointLeaseEntry,
} from './joint-budget-helpers.js';
import { loadTeam } from './profiles.js';
import { type TeamStore, assertTeamId } from './store.js';

/** 外部（Bot / Swarm）预算层适配器接口：接受统一 attemptRequestId，支持原子预留、回滚与独立结算。 */
export interface ExternalBudgetLayer {
  readonly layer: 'bot' | 'swarm';
  reserve(
    attemptRequestId: string,
    model: ModelProfile,
    outputTokens: number,
  ): { readonly reserved: boolean; readonly currency?: 'USD' | 'CNY' };
  markSent?(attemptRequestId: string): void;
  rollback(attemptRequestId: string): void;
  settle(attemptRequestId: string, model: ModelProfile, usage: Usage): void;
  markUnknown?(attemptRequestId: string): void;
}

/** 单次物理请求的联合预算票据。 */
export interface JointBudgetTicket {
  readonly attemptRequestId: string;
  readonly teamId: string;
  readonly date: string;
  readonly currency?: 'USD' | 'CNY';
  readonly teamReserved: boolean;
  readonly unpricedWarned?: boolean;
  readonly layers: readonly ExternalBudgetLayer[];
}

/**
 * 单一三层联合预算协调器（Team → Bot → Swarm）。
 *
 * 关键不变量：
 * 1. 每次物理 Provider 请求（含 Triage、Planner、重试与返工）生成唯一 `attemptRequestId`；
 * 2. 任一层预留失败立即原子回滚已预留层，绝不残留最坏占用；
 * 3. **准入与结算分离**：已合法发出的请求凭原始票据完成真实结算，即使期间发生撤权或 Stop；
 * 4. 发送后无 usage 或断连标记 `unknown` 保守占用，不假定请求免费。
 */
export class JointBudgetCoordinator {
  private readonly ownerHostId = `jhost_${randomUUID()}`;

  constructor(
    private readonly store: TeamStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private budgetFile(teamId: string): string {
    return `${assertTeamId(teamId)}/budget.json`;
  }
  private jointLedgerFile(teamId: string): string {
    return `${assertTeamId(teamId)}/joint-ledger.json`;
  }
  private writeJointPhase(teamId: string, entry: JointLedgerEntry): void {
    this.store.transact((tx) => {
      const map: Record<string, JointLedgerEntry> = JSON.parse(
        tx.read(this.jointLedgerFile(teamId)) ?? '{}',
      );
      map[entry.attemptRequestId] = entry;
      tx.write(this.jointLedgerFile(teamId), JSON.stringify(map));
    });
  }

  /**
   * 启动崩溃对账：
   * - 仅认领已过租约（`expiresAt <= now`，或显式 `force: true`）的孤儿票据，绝不误杀存活宿主在途票据；
   * - 未发送的 `reserving`/`reserved`/`rolling_back` 逐层幂等补偿，缺处理器或失败时保留 `rolling_back` 待续；
   * - 已发送的 `sent`/`settling` 标记 `unknown` 保守占用。
   */
  reconcilePending(
    teamId: string,
    layerHandlers: Readonly<Partial<Record<'bot' | 'swarm', ExternalBudgetLayer>>> = {},
    options: { readonly force?: boolean } = {},
  ): {
    readonly rolledBack: number;
    readonly markedUnknown: number;
    readonly pendingRetry: number;
  } {
    let rolledBack = 0;
    let markedUnknown = 0;
    let pendingRetry = 0;
    const nowMs = this.now().getTime();
    const entries: JointLedgerEntry[] = this.store.transact((tx) =>
      Object.values(
        JSON.parse(tx.read(this.jointLedgerFile(teamId)) ?? '{}') as Record<
          string,
          JointLedgerEntry
        >,
      ),
    );
    for (const entry of entries) {
      if (entry.phase === 'settled' || entry.phase === 'rolled_back' || entry.phase === 'unknown') {
        continue;
      }
      if (!options.force && entry.expiresAt > nowMs) continue;

      if (
        entry.phase === 'reserving' ||
        entry.phase === 'reserved' ||
        entry.phase === 'rolling_back'
      ) {
        const remaining: Array<'bot' | 'swarm'> = [];
        for (const name of [...(entry.pendingLayers ?? entry.layers)].reverse()) {
          const handler = layerHandlers[name];
          if (!handler) {
            remaining.push(name);
            continue;
          }
          try {
            handler.rollback(entry.attemptRequestId);
          } catch {
            remaining.push(name);
          }
        }
        if ((entry.teamReserved || entry.unpricedWarned) && entry.currency) {
          this.rollbackTeam(
            teamId,
            entry.date,
            entry.currency,
            entry.attemptRequestId,
            entry.unpricedWarned,
          );
        }
        const done = remaining.length === 0;
        this.writeJointPhase(teamId, {
          ...entry,
          pendingLayers: remaining,
          phase: done ? 'rolled_back' : 'rolling_back',
          updatedAt: nowMs,
        });
        if (done) rolledBack++;
        else pendingRetry++;
      } else if (entry.phase === 'sent' || entry.phase === 'settling') {
        for (const name of entry.layers) layerHandlers[name]?.markUnknown?.(entry.attemptRequestId);
        if (entry.teamReserved && entry.currency) {
          this.transitionTeamAttempt(
            {
              attemptRequestId: entry.attemptRequestId,
              teamId,
              date: entry.date,
              currency: entry.currency,
              teamReserved: true,
              layers: [],
            },
            'unknown',
          );
        }
        this.writeJointPhase(teamId, {
          ...entry,
          pendingLayers: [],
          phase: 'unknown',
          updatedAt: nowMs,
        });
        markedUnknown++;
      }
    }
    return { rolledBack, markedUnknown, pendingRetry };
  }

  /** 对外返回按日聚合摘要（不暴露单次尝试明文细节）。 */
  list(teamId: string): Array<Omit<TeamBudgetDay, 'attempts'>> {
    return this.store.transact((tx) => {
      loadTeam(tx, teamId);
      const days: TeamBudgetDay[] = JSON.parse(tx.read(this.budgetFile(teamId)) ?? '[]');
      return days.map(({ attempts: _attempts, ...summary }) => summary);
    });
  }
  /** 原子预留 Team 与各附加层（Bot / Swarm）额度。 */
  reserve(options: {
    readonly teamId: string;
    readonly model: ModelProfile;
    readonly outputTokens: number;
    readonly authorize?: () => void;
    readonly layers?: readonly ExternalBudgetLayer[];
  }): JointBudgetTicket {
    const { teamId, model, outputTokens, authorize, layers = [] } = options;
    const attemptRequestId = `att_${randomUUID()}`;
    const nowDate = this.now();
    const date = dateKey(nowDate);
    let teamReserved = false;
    let unpricedWarned = false;
    let currency: 'USD' | 'CNY' | undefined;

    // 1. 预留 Team 层并无条件先持久化联合事务 reserving 状态（即使未配 Team 日预算）
    const nowMs = nowDate.getTime();
    this.store.transact((tx) => {
      const team = loadTeam(tx, teamId);
      if (team.status !== 'active') {
        throw Error(team.status === 'paused' ? 'TEAM_PAUSED' : 'TEAM_ARCHIVED');
      }
      authorize?.();
      const limit = team.dailyBudget;
      if (limit) {
        currency = limit.currency;
        const days: TeamBudgetDay[] = JSON.parse(tx.read(this.budgetFile(teamId)) ?? '[]');
        let day = days.find((d) => d.date === date && d.currency === limit.currency);
        if (!day) {
          day = {
            date,
            currency: limit.currency,
            spentMicros: 0,
            reservedMicros: 0,
            unpricedCount: 0,
            attempts: {},
          };
          days.push(day);
        }
        const maxMicros = Math.floor(limit.amount * 1e6);
        if (
          !Number.isSafeInteger(maxMicros) ||
          maxMicros < 1 ||
          day.spentMicros + day.reservedMicros >= maxMicros
        ) {
          throw Error('TEAM_BUDGET_EXHAUSTED');
        }
        const upper =
          model.pricing?.currency === limit.currency
            ? quoteUpperMicros(model, outputTokens)
            : undefined;
        if (upper === undefined) {
          if (limit.onUnknownPrice !== 'warn_only') throw Error('TEAM_PRICE_UNKNOWN');
          day.unpricedCount += 1;
          unpricedWarned = true;
        } else {
          if (day.spentMicros + day.reservedMicros + upper > maxMicros) {
            throw Error('TEAM_BUDGET_EXHAUSTED');
          }
          day.reservedMicros += upper;
          teamReserved = true;
        }
        day.attempts[attemptRequestId] = {
          attemptRequestId,
          upperMicros: upper ?? 0,
          state: upper === undefined ? 'settled' : 'reserved',
          timezoneOffset: nowDate.getTimezoneOffset(),
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        tx.write(this.budgetFile(teamId), JSON.stringify(days));
        tx.audit('host.teams', 'team.budget_changed', {
          teamId,
          attemptRequestId,
          currency: limit.currency,
          amount: upper ?? 0,
          decision: upper === undefined ? 'unpriced_warn' : 'reserved',
        });
      }
      if (limit || layers.length > 0) {
        const jMap: Record<string, JointLedgerEntry> = JSON.parse(
          tx.read(this.jointLedgerFile(teamId)) ?? '{}',
        );
        const layerNames = layers.map((l) => l.layer);
        jMap[attemptRequestId] = {
          attemptRequestId,
          teamId,
          ownerHostId: this.ownerHostId,
          expiresAt: nowMs + JOINT_LEASE_MS,
          date,
          currency,
          teamReserved,
          unpricedWarned,
          layers: layerNames,
          pendingLayers: layerNames,
          phase: 'reserving',
          updatedAt: nowMs,
        };
        tx.write(this.jointLedgerFile(teamId), JSON.stringify(jMap));
      }
    });

    // 2. 依次预留 Bot / Swarm 层；任一层失败逐层回滚，失败层保留于 pendingLayers 供后续对账续跑
    const reservedLayers: ExternalBudgetLayer[] = [];
    try {
      for (const layer of layers) {
        const res = layer.reserve(attemptRequestId, model, outputTokens);
        if (res.reserved) reservedLayers.push(layer);
      }
    } catch (error) {
      const failedRollback: Array<'bot' | 'swarm'> = [];
      for (const done of [...reservedLayers].reverse()) {
        try {
          done.rollback(attemptRequestId);
        } catch {
          failedRollback.push(done.layer);
        }
      }
      if ((teamReserved || unpricedWarned) && currency) {
        this.rollbackTeam(teamId, date, currency, attemptRequestId, unpricedWarned);
      }
      this.writeJointPhase(teamId, {
        attemptRequestId,
        teamId,
        ownerHostId: this.ownerHostId,
        expiresAt: this.now().getTime(),
        date,
        currency,
        teamReserved,
        unpricedWarned,
        layers: reservedLayers.map((l) => l.layer),
        pendingLayers: failedRollback,
        phase: failedRollback.length === 0 ? 'rolled_back' : 'rolling_back',
        updatedAt: this.now().getTime(),
      });
      throw error;
    }

    if (teamReserved || unpricedWarned || reservedLayers.length > 0) {
      const layerNames = reservedLayers.map((l) => l.layer);
      this.writeJointPhase(teamId, {
        attemptRequestId,
        teamId,
        ownerHostId: this.ownerHostId,
        expiresAt: this.now().getTime() + JOINT_LEASE_MS,
        date,
        currency,
        teamReserved,
        unpricedWarned,
        layers: layerNames,
        pendingLayers: layerNames,
        phase: 'reserved',
        updatedAt: this.now().getTime(),
      });
    }
    return {
      attemptRequestId,
      teamId,
      date,
      ...(currency ? { currency } : {}),
      teamReserved,
      unpricedWarned,
      layers: reservedLayers,
    };
  }
  /** 标记物理请求已发往外部 Provider（同事务核验票据仍有效，防止已释放票据继续发请求）。 */
  markSent(ticket: JointBudgetTicket): void {
    const nowMs = this.now().getTime();
    this.store.transact((tx) => {
      if (ticket.teamReserved && ticket.currency) {
        const days: TeamBudgetDay[] = JSON.parse(tx.read(this.budgetFile(ticket.teamId)) ?? '[]');
        const day = days.find((d) => d.date === ticket.date && d.currency === ticket.currency);
        const rec = day?.attempts[ticket.attemptRequestId];
        if (!day || !rec || rec.state !== 'reserved') throw Error('TEAM_BUDGET_TICKET_STALE');
        day.attempts[ticket.attemptRequestId] = { ...rec, state: 'sent', updatedAt: nowMs };
        tx.write(this.budgetFile(ticket.teamId), JSON.stringify(days));
      }
      const map: Record<string, JointLedgerEntry> = JSON.parse(
        tx.read(this.jointLedgerFile(ticket.teamId)) ?? '{}',
      );
      const cur = map[ticket.attemptRequestId];
      if (cur) {
        if (cur.phase === 'rolled_back' || cur.phase === 'rolling_back') {
          throw Error('TEAM_BUDGET_TICKET_STALE');
        }
        map[ticket.attemptRequestId] = {
          ...cur,
          phase: 'sent',
          expiresAt: nowMs + JOINT_LEASE_MS,
          updatedAt: nowMs,
        };
        tx.write(this.jointLedgerFile(ticket.teamId), JSON.stringify(map));
      }
    });
    for (const layer of ticket.layers) layer.markSent?.(ticket.attemptRequestId);
  }

  /** 尚未发往 Provider 前的原子回滚释放（含 warn_only 计数与外层失败保留待重试）。 */
  rollback(ticket: JointBudgetTicket): void {
    const failedLayers: Array<'bot' | 'swarm'> = [];
    for (const layer of [...ticket.layers].reverse()) {
      try {
        layer.rollback(ticket.attemptRequestId);
      } catch {
        failedLayers.push(layer.layer);
      }
    }
    if ((ticket.teamReserved || ticket.unpricedWarned) && ticket.currency) {
      this.rollbackTeam(
        ticket.teamId,
        ticket.date,
        ticket.currency,
        ticket.attemptRequestId,
        Boolean(ticket.unpricedWarned),
      );
    }
    this.store.transact((tx) => {
      const map: Record<string, JointLedgerEntry> = JSON.parse(
        tx.read(this.jointLedgerFile(ticket.teamId)) ?? '{}',
      );
      const cur = map[ticket.attemptRequestId];
      if (!cur) return;
      map[ticket.attemptRequestId] = {
        ...cur,
        pendingLayers: failedLayers,
        phase: failedLayers.length === 0 ? 'rolled_back' : 'rolling_back',
        updatedAt: this.now().getTime(),
      };
      tx.write(this.jointLedgerFile(ticket.teamId), JSON.stringify(map));
    });
  }
  /**
   * 按真实 usage 结算费用并释放预留差额。
   * 故意不重新调用 `authorize()`：已合法发出的请求即便随后发生撤权或 Stop 也必须结清真实账目。
   */
  settle(ticket: JointBudgetTicket, model: ModelProfile, usage: Usage): void {
    if (
      ![usage.promptTokens, usage.completionTokens, usage.totalTokens].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      usage.totalTokens === 0 ||
      usage.totalTokens !== usage.promptTokens + usage.completionTokens
    ) {
      this.markUnknown(ticket);
      return;
    }
    let teamSettled = false;
    if (ticket.teamReserved && ticket.currency) {
      const cost = calculateUsageCost(usage, model.pricing);
      if (!cost.available || cost.currency !== ticket.currency) {
        this.markUnknown(ticket);
        return;
      }
      const actual = Math.ceil(cost.cost * 1e6);
      if (Number.isSafeInteger(actual) && actual >= 0) {
        this.store.transact((tx) => {
          const days: TeamBudgetDay[] = JSON.parse(tx.read(this.budgetFile(ticket.teamId)) ?? '[]');
          const day = days.find((d) => d.date === ticket.date && d.currency === ticket.currency);
          const rec = day?.attempts[ticket.attemptRequestId];
          if (
            !day ||
            !rec ||
            (rec.state !== 'reserved' && rec.state !== 'sent' && rec.state !== 'unknown')
          ) {
            return;
          }
          day.reservedMicros = Math.max(0, day.reservedMicros - rec.upperMicros);
          day.spentMicros += actual;
          day.attempts[ticket.attemptRequestId] = {
            ...rec,
            actualMicros: actual,
            state: 'settled',
            updatedAt: this.now().getTime(),
          };
          tx.write(this.budgetFile(ticket.teamId), JSON.stringify(days));
          teamSettled = true;
          tx.audit('host.teams', 'team.budget_changed', {
            teamId: ticket.teamId,
            attemptRequestId: ticket.attemptRequestId,
            currency: ticket.currency,
            amount: actual,
            decision: 'settled',
          });
        });
      }
    }
    if (teamSettled || !ticket.teamReserved) {
      this.updateJointPhaseIfExists(ticket.teamId, ticket.attemptRequestId, 'settling');
      for (const layer of ticket.layers) {
        layer.settle(ticket.attemptRequestId, model, usage);
      }
      this.updateJointPhaseIfExists(ticket.teamId, ticket.attemptRequestId, 'settled');
    }
  }

  /** 请求已发出但流中断或缺少 usage 时标记 unknown，保守保留预留待人工核对。 */
  markUnknown(ticket: JointBudgetTicket): void {
    if (ticket.teamReserved && ticket.currency) this.transitionTeamAttempt(ticket, 'unknown');
    for (const layer of ticket.layers) layer.markUnknown?.(ticket.attemptRequestId);
    this.updateJointPhaseIfExists(ticket.teamId, ticket.attemptRequestId, 'unknown');
  }
  private updateJointPhaseIfExists(
    teamId: string,
    attemptRequestId: string,
    phase: JointLedgerEntry['phase'],
  ): void {
    this.store.transact((tx) => {
      const map: Record<string, JointLedgerEntry> = JSON.parse(
        tx.read(this.jointLedgerFile(teamId)) ?? '{}',
      );
      const cur = map[attemptRequestId];
      if (!cur) return;
      map[attemptRequestId] = { ...cur, phase, updatedAt: this.now().getTime() };
      tx.write(this.jointLedgerFile(teamId), JSON.stringify(map));
    });
  }
  /** 包装 ModelProvider，自动对每次物理迭代执行联合预留、发送标记、真实结算或保守占用。 */
  wrapProvider(options: {
    readonly teamId: string;
    readonly model: ModelProfile;
    readonly provider: ModelProvider;
    readonly authorize?: () => void;
    readonly layers?: readonly ExternalBudgetLayer[];
  }): ModelProvider {
    const coordinator = this;
    const { teamId, model, provider, authorize, layers } = options;
    return {
      name: provider.name,
      binding: provider.binding,
      credentialsReady: provider.credentialsReady,
      assembleToolResults: (results) => provider.assembleToolResults(results),
      async *create(request) {
        const outputTokens = request.maxTokens ?? model.maxOutputTokens ?? 4096;
        const ticket = coordinator.reserve({
          teamId,
          model,
          outputTokens,
          authorize,
          layers,
        });
        let settled = false;
        let sent = false;
        const renewTimer = setInterval(() => {
          try {
            coordinator.store.transact((tx) =>
              renewJointLeaseEntry({
                readLedger: () => tx.read(coordinator.jointLedgerFile(teamId)),
                writeLedger: (raw) => tx.write(coordinator.jointLedgerFile(teamId), raw),
                attemptRequestId: ticket.attemptRequestId,
                ownerHostId: coordinator.ownerHostId,
                nowMs: coordinator.now().getTime(),
              }),
            );
          } catch {
            /* 心跳失败不中断正常流 */
          }
        }, 20_000);
        try {
          const stream = provider.create({ ...request, maxTokens: outputTokens });
          coordinator.markSent(ticket);
          sent = true;
          for await (const event of stream) {
            if (event.type === 'message_stop' && event.usage) {
              coordinator.settle(ticket, model, event.usage);
              settled = true;
            }
            yield event;
          }
        } finally {
          clearInterval(renewTimer);
          if (!settled) {
            if (sent) coordinator.markUnknown(ticket);
            else coordinator.rollback(ticket);
          }
        }
      },
    };
  }

  private rollbackTeam(
    teamId: string,
    date: string,
    currency: 'USD' | 'CNY',
    attemptRequestId: string,
    decrementUnpriced = false,
  ): void {
    this.store.transact((tx) => {
      const days: TeamBudgetDay[] = JSON.parse(tx.read(this.budgetFile(teamId)) ?? '[]');
      const day = days.find((d) => d.date === date && d.currency === currency);
      const rec = day?.attempts[attemptRequestId];
      if (
        !day ||
        !rec ||
        rec.state === 'released' ||
        (rec.state !== 'reserved' && !decrementUnpriced)
      )
        return;
      day.reservedMicros = Math.max(0, day.reservedMicros - rec.upperMicros);
      if (decrementUnpriced) day.unpricedCount = Math.max(0, day.unpricedCount - 1);
      day.attempts[attemptRequestId] = {
        ...rec,
        state: 'released',
        updatedAt: this.now().getTime(),
      };
      tx.write(this.budgetFile(teamId), JSON.stringify(days));
    });
  }
  private transitionTeamAttempt(ticket: JointBudgetTicket, state: 'sent' | 'unknown'): void {
    this.store.transact((tx) => {
      const days: TeamBudgetDay[] = JSON.parse(tx.read(this.budgetFile(ticket.teamId)) ?? '[]');
      const day = days.find((d) => d.date === ticket.date && d.currency === ticket.currency);
      const rec = day?.attempts[ticket.attemptRequestId];
      if (!day || !rec || rec.state === 'settled' || rec.state === 'released') return;
      day.attempts[ticket.attemptRequestId] = { ...rec, state, updatedAt: this.now().getTime() };
      tx.write(this.budgetFile(ticket.teamId), JSON.stringify(days));
    });
  }
}
