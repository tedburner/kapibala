import { type BotStore, type BotTransaction, botSegment } from './store.js';

const slots = ['home', 'patrol', 'task-1', 'task-2'] as const;
type Slot = (typeof slots)[number];
const TTL = 30_000;

/** 运行租约的身份由槽、代次、宿主实例和运行共同确定，PID 仅辅助核查。 */
export interface BotRunLease {
  readonly botId: string;
  readonly slotId: Slot;
  readonly ownerHostId: string;
  readonly ownerPid: number;
  readonly runId: string;
  readonly fencingToken: number;
  readonly heartbeatAt: number;
  readonly expiresAt: number;
}
type Ledger = Partial<Record<Slot, { token: number; active?: BotRunLease }>>;

/** 槽位保留历史代次。过期只冻结，确认旧运行停止后才能回收。 */
export class BotLeases {
  constructor(
    private readonly store: BotStore,
    private readonly hostId: string,
    private readonly now = Date.now,
  ) {}

  private update<T>(
    id: string,
    fn: (ledger: Ledger, tx: BotTransaction, now: number) => T,
    owned?: BotTransaction,
  ) {
    const apply = (tx: BotTransaction) => {
      const key = `${botSegment(id)}/leases.json`;
      const ledger: Ledger = JSON.parse(tx.read(key) ?? '{}');
      const result = fn(ledger, tx, this.now());
      tx.write(key, JSON.stringify(ledger));
      return result;
    };
    return owned ? apply(owned) : this.store.transact(apply);
  }

  /** 独立分配一个巡检或两个任务槽，同一运行不得同时占用多个槽。 */
  claim(
    botId: string,
    runId: string,
    kind: 'home' | 'patrol' | 'task',
    owned?: BotTransaction,
  ): BotRunLease {
    return this.update(
      botId,
      (ledger, _, now) => {
        if (slots.some((s) => ledger[s]?.active?.runId === runId))
          throw Error('BOT_ALREADY_RUNNING');
        const slotId = slots.find(
          (s) => (kind === 'task' ? s.startsWith('task-') : s === kind) && !ledger[s]?.active,
        );
        if (!slotId) throw Error('BOT_BUSY');
        const fencingToken = (ledger[slotId]?.token ?? 0) + 1;
        if (!Number.isSafeInteger(fencingToken)) throw Error('BOT_LEASE_INVALID');
        const active = {
          botId,
          runId,
          slotId,
          ownerHostId: this.hostId,
          ownerPid: process.pid,
          fencingToken,
          heartbeatAt: now,
          expiresAt: now + TTL,
        };
        ledger[slotId] = { token: fencingToken, active };
        return active;
      },
      owned,
    );
  }

  private checked(ledger: Ledger, lease: BotRunLease, now: number, recover = false) {
    const current = ledger[lease.slotId]?.active;
    if (
      !current ||
      current.fencingToken !== lease.fencingToken ||
      current.runId !== lease.runId ||
      current.ownerHostId !== lease.ownerHostId ||
      current.ownerPid !== lease.ownerPid ||
      (recover
        ? current.expiresAt > now
        : current.ownerHostId !== this.hostId ||
          current.ownerPid !== process.pid ||
          current.expiresAt <= now)
    )
      throw Error('BOT_LEASE_STALE');
    return current;
  }

  /** 用已有事务进行预算或工具调用前的代次校验，禁止递归加锁。 */
  verify(lease: BotRunLease, tx: BotTransaction) {
    this.checked(
      JSON.parse(tx.read(`${botSegment(lease.botId)}/leases.json`) ?? '{}'),
      lease,
      this.now(),
    );
  }

  /** 只有仍持有当前代次的宿主可延长租期。 */
  renew(lease: BotRunLease) {
    return this.update(lease.botId, (ledger, _, now) => {
      const active = {
        ...this.checked(ledger, lease, now),
        heartbeatAt: now,
        expiresAt: now + TTL,
      };
      ledger[lease.slotId] = { token: active.fencingToken, active };
      return active;
    });
  }

  /** 写入与最后一次有效性检查同锁，迟到结果禁止更新账本。 */
  commit<T>(lease: BotRunLease, fn: (tx: BotTransaction) => T) {
    return this.update(lease.botId, (ledger, tx, now) => {
      this.checked(ledger, lease, now);
      const result = fn(tx);
      this.checked(ledger, lease, this.now());
      return result;
    });
  }

  /** 正常释放不重置代次。 */
  release(lease: BotRunLease, owned?: BotTransaction) {
    this.update(
      lease.botId,
      (ledger, _, now) => {
        this.checked(ledger, lease, now);
        ledger[lease.slotId] = { token: lease.fencingToken };
      },
      owned,
    );
  }

  /** 仅供核对外部请求和工作树、确认原运行已停止的恢复流程使用，禁止仅据超时调用。 */
  reconcileStopped(lease: BotRunLease) {
    this.update(lease.botId, (ledger, _, now) => {
      this.checked(ledger, lease, now, true);
      ledger[lease.slotId] = { token: lease.fencingToken };
    });
  }
}
