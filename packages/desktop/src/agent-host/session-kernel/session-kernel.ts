import { randomUUID } from 'node:crypto';
import { WorkspaceLeaseCoordinator } from '@kiturone/kapibala';
import type { createManagedSession } from '@kiturone/kapibala-host/host';
import { REMOTE_LIMITS } from '@kiturone/kapibala-protocol/remote';
import { LIMITS, type Notification } from '../../shared/contracts.js';
import {
  type Inspection,
  InspectionSchema,
  type RuntimeSnapshot,
} from '../../shared/observations.js';
import type { Lane } from '../../shared/wire-peer.js';
import { LatestSnapshot } from '../latest-snapshot.js';
import { InteractionGate } from './interaction-gate.js';
import { PresentationViews } from './presentation-views.js';
import { RunLedger } from './run-ledger.js';
import { SlotAssembler } from './slot-assembly.js';
import type { OpenArgs } from './slot-assembly.js';
import type {
  OpenedSession,
  Scope,
  SessionKernelHost,
  SessionOrigin,
  SessionWorktreeRequest,
  Slot,
} from './types.js';
import { REMOTE_SLOT_IDLE_MS } from './types.js';

/** 准入键：工作区与 conversationId 以不会出现在 ID 里的分隔符拼接，跨空间同名 ID 不会互相命中。 */
function admissionKey(workspaceId: string, conversationId: string | undefined): string | undefined {
  return conversationId === undefined ? undefined : `${workspaceId}\u0000${conversationId}`;
}

function describe(slot: Slot): OpenedSession {
  const worktree = slot.handle.worktree();
  return {
    ...slot.scope,
    conversationId: slot.handle.conversationId,
    configuration: slot.handle.configuration(),
    ...(worktree ? { worktree } : {}),
  };
}

export type { SessionKernelHost } from './types.js';

/**
 * 桌面会话内核：统一持有已打开会话、在途打开、运行回执与待结算交互。
 * 前置约束：同一进程同一代服务只有一个内核；本地与远程处理器都经它打开、关闭、准入与发布。
 * 失败边界：任何关闭失败都保留槽位并标记 cleanupFailed，不提前归还名额；失联后拒绝一切新打开与运行。
 * 设计取舍：槽位按本进程生成的 sessionId 登记，按「工作区 + conversationId」查找，跨空间同名 ID 不会互相命中。
 */
export class DesktopSessionKernel {
  private readonly sessions = new Map<string, Slot>();
  /** 在途打开的去重登记：每条各占一个容量名额，也是失联清理的等待对象。 */
  private readonly openings = new Map<string, Promise<unknown>>();
  /** 同一会话的在途预占：后到的打开复用其结果，不重复装配。 */
  private readonly reserved = new Map<string, Promise<OpenedSession>>();
  /** 远程独占槽位；空闲计时只在这一小集合内推进。 */
  private remoteOpening = 0;
  private readonly remote = new Set<Slot>();
  /** 按准入键登记的槽位观察方；与槽位生命周期无关，槽位回收后登记仍在。 */
  private readonly slotListeners = new Map<string, Set<(slot: Slot | undefined) => void>>();
  /** 准入串行段的队尾：回收与满额打开按到达顺序逐段执行。 */
  private admissionTail: Promise<void> = Promise.resolve();
  private disposed = false;
  private runtimeRevision = 0;
  private readonly runtimeStream: LatestSnapshot<RuntimeSnapshot>;
  /** 所有会话共享的工作区租约协调器：同一工作区内的句柄必须看到彼此的读写租约。 */
  readonly leases = new WorkspaceLeaseCoordinator();
  readonly interactions: InteractionGate;
  readonly runs: RunLedger;
  readonly views: PresentationViews;
  private readonly assembler: SlotAssembler;

  constructor(
    private readonly host: SessionKernelHost,
    assemble: typeof createManagedSession,
  ) {
    this.runtimeStream = new LatestSnapshot(
      (subscriptionId, snapshot) =>
        this.host.notify({ type: 'session.runtimeChanged', subscriptionId, snapshot }, 'data'),
      (subscriptionId) => {
        if (!this.disposed)
          void this.host
            .notify({ type: 'session.runtimeInvalidated', subscriptionId }, 'control')
            .catch(() => {});
      },
    );
    this.interactions = new InteractionGate(this, host);
    this.runs = new RunLedger(this, host);
    this.views = new PresentationViews(this, (event, lane) => host.notify(event, lane));
    this.assembler = new SlotAssembler(host, assemble, this.interactions, this.leases, {
      dead: () => this.disposed,
      runs: () => ({
        autoResume: (slot, input, signal) => this.runs.autoResume(slot, input, signal),
        isIdle: (slot) => this.hostIdle(slot),
      }),
      inspectionChanged: (slot) => this.inspectionChanged(slot),
      runtimeChanged: () => this.runtimeChanged(),
    });
  }

  /** 自动续跑前的宿主空闲判定：过渡态复查、运行额度与本地视图就绪在同一处判定。 */
  private hostIdle(current: Slot): boolean {
    if (this.disposed || current.cleanupFailed || current.closing) return false;
    this.runs.settleIfDone(current);
    if (current.run && current.run.phase !== 'idle') return false;
    if (this.counts().runs >= LIMITS.runs) return false;
    // 若当前标签已建立视图订阅但尚未完成初始快照安装，暂缓一拍避免运行在半安装视图上启动。
    if (current.view && (!current.view.installed || !current.view.valid)) return false;
    return true;
  }

  /** 内核是否已失联；置真后不再打开、运行或向页面投递。 */
  get dead(): boolean {
    return this.disposed;
  }

  /** 按槽位 ID 读取会话；不校验工作区，需要归属校验的调用方走 slot()。 */
  session(sessionId: string): Slot | undefined {
    return this.sessions.get(sessionId);
  }

  /** 槽位 ID 是否仍在登记中。 */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** 全部已登记会话的只读快照列表。 */
  allSlots(): readonly Slot[] {
    return this.slots();
  }

  private slots(): Slot[] {
    return [...this.sessions.values()];
  }

  /** 只供测试和监督读取的数字事实，不暴露会话、Provider、原历史或密钥。 */
  counts(): {
    sessions: number;
    runs: number;
    approvals: number;
    operations: number;
  } {
    return {
      sessions: this.sessions.size,
      runs: this.slots().filter((slot) => slot.run && slot.run.phase !== 'idle').length,
      approvals: this.interactions.approvalCount,
      operations: this.runs.size,
    };
  }

  /** 订阅全部会话的运行态快照；返回当前快照供页面直接落地。 */
  subscribeRuntime(subscriptionId: string): RuntimeSnapshot {
    this.runtimeStream.subscribe(subscriptionId);
    return this.runtimeSnapshot();
  }

  /** 解除运行态快照订阅。 */
  unsubscribeRuntime(subscriptionId: string): void {
    this.runtimeStream.unsubscribe(subscriptionId);
  }

  /**
   * 统一准入：本地打开与远程发送按「工作区 + conversationId」共用同一入口。
   * 前置约束：同键在途打开只装配一次，后到者复用其结果；新建会话没有键，各自独立占名额。
   * 失败边界：容量不足抛 SESSION_LIMIT，预占随打开落定归还；失联后一律 HOST_UNAVAILABLE。
   * 设计取舍：查表、预占与容量判定都在同步前段完成，任何 await 之前不给并发打开留下重复装配的窗口。
   */
  open(
    workspaceId: string,
    conversationId?: string,
    initialProfileId?: string,
    worktree?: SessionWorktreeRequest,
    origin: SessionOrigin = 'local',
  ): Promise<OpenedSession> {
    if (this.disposed) return Promise.reject(new Error('HOST_UNAVAILABLE'));
    const args: OpenArgs = { workspaceId, conversationId, initialProfileId, worktree, origin };
    const key = admissionKey(workspaceId, conversationId);
    const pending = key ? this.reserved.get(key) : undefined;
    if (pending) {
      // 复用正在打开的结果：主打开落定后按本次来源重新准入，本地打开在这一步完成接管。
      return pending.then((opened) => {
        const slot = this.sessions.get(opened.sessionId);
        if (this.disposed || !slot || slot.scope.workspaceId !== workspaceId)
          throw new Error('HOST_UNAVAILABLE');
        return this.admit(slot, origin);
      });
    }
    if (conversationId !== undefined) {
      const known = this.findSlot(workspaceId, conversationId);
      if (known) return Promise.resolve().then(() => this.admit(known, origin));
    }
    if (origin === 'remote') {
      if (this.remote.size + this.remoteOpening >= REMOTE_LIMITS.remoteSessions)
        return Promise.reject(new Error('SESSION_LIMIT'));
      this.remoteOpening++;
    }
    return this.track(
      args,
      this.occupancy() >= LIMITS.sessions
        ? this.locked(() => this.openWithCapacity(args))
        : this.openSession(args),
    );
  }

  /** 已占名额：已登记槽位加上去重后的在途打开。 */
  private occupancy(): number {
    return this.sessions.size + this.openings.size;
  }

  /** 登记在途打开：容量计数、同键复用与失联清理等待共用这一份登记，落定即撤销。 */
  private track(args: OpenArgs, task: Promise<OpenedSession>): Promise<OpenedSession> {
    const key = admissionKey(args.workspaceId, args.conversationId);
    this.openings.set(key ?? randomUUID(), task);
    if (key) this.reserved.set(key, task);
    const forget = () => {
      if (args.origin === 'remote') this.remoteOpening--;
      if (key && this.reserved.get(key) === task) this.reserved.delete(key);
      for (const [token, pending] of this.openings)
        if (pending === task) this.openings.delete(token);
    };
    void task.then(forget, forget);
    return task;
  }

  /** 准入串行段：段与段之间不并发，段内复查容量与回收资格时看到的是上一段的最终结果。 */
  private locked<T>(section: () => Promise<T>): Promise<T> {
    const previous = this.admissionTail;
    let release!: () => void;
    this.admissionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return previous.then(section).finally(release);
  }

  /**
   * 满额时的准入：本地来源先回收空闲的远程独占槽位，回收后在同一段内复查容量。
   * 前置约束：只有本地打开触发回收，远程打开满额直接 SESSION_LIMIT。
   * 失败边界：回收清理失败时名额不归还，本次打开随之失败；没有可回收对象返回 SESSION_LIMIT。
   */
  private async openWithCapacity(args: OpenArgs): Promise<OpenedSession> {
    if (this.disposed) throw new Error('HOST_UNAVAILABLE');
    // 本次打开自身已登记在途：名额判定把它除外，等价于「除本次之外是否还有空位」。
    const others = () => this.occupancy() - 1;
    let spare = others() < LIMITS.sessions;
    if (!spare && args.origin === 'local') {
      const victim = this.slots().find((slot) => this.idleRemote(slot));
      if (victim) {
        await this.close(victim);
        spare = others() < LIMITS.sessions;
      }
    }
    if (!spare) throw new Error('SESSION_LIMIT');
    return await this.openSession(args);
  }

  /** 已有槽位的准入：本地来源在此原子接管远程独占会话，之后沿用同一槽位与 sessionId。 */
  private admit(slot: Slot, origin: SessionOrigin): OpenedSession {
    if (this.disposed) throw new Error('HOST_UNAVAILABLE');
    if (slot.cleanupFailed) throw new Error('SESSION_CLEANUP_FAILED');
    if (slot.closing) throw new Error('SESSION_BUSY');
    if (origin === 'local') this.claimLocal(slot);
    return describe(slot);
  }

  /**
   * 本地接管：把远程独占会话原子转为本地持有并取消回收计时，槽位与 sessionId 不变。
   * 前置约束：只由本地入口调用（本地打开、本地视图订阅、本地发送）；远程处理器不得调用。
   * 失败边界：非远程独占的槽位是空操作；关闭中或清理失败的槽位不改归属，由调用方的准入检查拒绝。
   */
  claimLocal(slot: Slot): void {
    if (!slot.remoteOnly) return;
    slot.remoteOnly = undefined;
    this.remote.delete(slot);
    this.cancelReclaim(slot);
    this.runtimeChanged();
  }

  /**
   * 登记某会话「槽位已登记 / 已释放」的观察回调，返回幂等的取消函数。
   * 前置约束：按工作区与 conversationId 索引，允许先有订阅、后有槽位；登记时已有槽位的话由调用方自行读取。
   * 失败边界：回调在准入段内同步执行，异常只影响该订阅方。
   * 设计取舍：观察订阅不挂在 Slot 上，槽位回收后登记仍在，只读视图因此可以跨越槽位生命周期。
   */
  watch(
    workspaceId: string,
    conversationId: string,
    listener: (slot: Slot | undefined) => void,
  ): () => void {
    const key = admissionKey(workspaceId, conversationId);
    if (!key) return () => {};
    const listeners = this.slotListeners.get(key) ?? new Set();
    listeners.add(listener);
    this.slotListeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.slotListeners.delete(key);
    };
  }

  /** 通报某会话的槽位已登记或已释放；观察方异常不得中断其它订阅方或准入自身的状态推进。 */
  private publish(workspaceId: string, conversationId: string, slot: Slot | undefined): void {
    const key = admissionKey(workspaceId, conversationId);
    for (const listener of (key && this.slotListeners.get(key)) || [])
      try {
        listener(slot);
      } catch {
        /* 单个订阅方失效不影响其余订阅。 */
      }
  }

  /** 远程独占槽位满足空闲条件即开始计时，条件被打破立即取消；本地接管与关闭另行清除。 */
  private syncReclaim(): void {
    for (const slot of this.remote) {
      if (!this.idleRemote(slot)) {
        this.cancelReclaim(slot);
        continue;
      }
      slot.reclaim ??= setTimeout(() => {
        slot.reclaim = undefined;
        void this.reclaim(slot);
      }, REMOTE_SLOT_IDLE_MS);
      slot.reclaim.unref?.();
    }
  }

  private cancelReclaim(slot: Slot): void {
    if (slot.reclaim) clearTimeout(slot.reclaim);
    slot.reclaim = undefined;
  }

  /** 计时到点：回到准入段复查资格后关闭；清理失败时槽位保留并标记失败，名额不归还。 */
  private reclaim(slot: Slot): Promise<void> {
    return this.locked(async () => {
      if (this.disposed || !this.idleRemote(slot)) return;
      await this.close(slot).catch(() => {});
    });
  }

  /** 回收资格：远程独占且无本地视图、无在途运行、无待结算的审批、提问或对话框交互。 */
  private idleRemote(slot: Slot): boolean {
    return (
      slot.remoteOnly === true &&
      !slot.view &&
      !slot.closing &&
      !slot.cleanupFailed &&
      !(slot.run && slot.run.phase !== 'idle') &&
      this.interactions.approvalsOf(slot).length === 0 &&
      this.interactions.questionsOf(slot).length === 0 &&
      !this.interactions.hasInteraction(slot.scope.sessionId)
    );
  }

  /** 装配并登记一个新会话；调用方已完成查表、预占与容量判定。 */
  private async openSession(args: OpenArgs): Promise<OpenedSession> {
    const slot = await this.assembler.open(args);
    // 装配落定到登记之间没有 await：归属与登记在同一拍内对其它打开可见。
    if (args.origin === 'remote') slot.remoteOnly = true;
    this.sessions.set(slot.scope.sessionId, slot);
    if (slot.remoteOnly) this.remote.add(slot);
    this.runtimeChanged();
    this.publish(args.workspaceId, slot.handle.conversationId, slot);
    return describe(slot);
  }

  private runtimeSnapshot(): RuntimeSnapshot {
    return {
      revision: this.runtimeRevision,
      items: this.slots().map((slot) => ({
        ...slot.scope,
        conversationId: slot.handle.conversationId,
        runId: slot.run?.runId,
        phase: slot.run?.phase ?? 'idle',
        result: slot.run?.result,
        approvals: this.interactions.approvalsOf(slot).length,
        cleanup: slot.closing ? 'closing' : slot.cleanupFailed ? 'failed' : 'none',
        // 只统计仍在监视中的条目：终态不再需要徽标，历史可从观察面查看。
        watches: slot.handle.watches().filter((item) => item.state === 'armed').length,
        startedAt: slot.run?.startedAt,
        settledAt: slot.run?.settledAt,
      })),
    };
  }

  /** 复查槽位的 settling 过渡态；发送、取消与审批入口共用同一实现。 */
  settleIfDone(slot: Slot): void {
    this.runs.settleIfDone(slot);
  }

  /** 推进运行态修订号并广播；失联后只递增不投递。 */
  runtimeChanged(): void {
    this.runtimeRevision++;
    if (this.disposed) return;
    this.syncReclaim();
    this.runtimeStream.push(this.runtimeSnapshot());
  }

  /** 生成带递增修订号的检查面快照；输出经契约校验，形状不合法时抛出而不是静默裁剪。 */
  inspect(slot: Slot): Inspection {
    return InspectionSchema.parse({
      ...slot.handle.inspection(),
      revision: ++slot.inspectionRevision,
    });
  }

  /** 合并同一微任务内的多次检查面变化，只有前台订阅的槽位会触发推送。 */
  inspectionChanged(slot: Slot): void {
    if (this.disposed || !slot.view || slot.inspectionScheduled) return;
    slot.inspectionScheduled = true;
    queueMicrotask(() => {
      slot.inspectionScheduled = false;
      if (this.disposed || !slot.view) return;
      try {
        slot.inspectionStream?.push(this.inspect(slot));
      } catch {
        const subscriptionId = slot.view?.id;
        slot.inspectionStream?.close();
        if (subscriptionId)
          void this.host
            .notify(
              {
                type: 'session.inspectionInvalidated',
                ...slot.scope,
                subscriptionId,
              },
              'control',
            )
            .catch(() => {});
      }
    });
  }

  /** 按作用域取会话槽位；槽位不存在或不属于该工作区时抛 SESSION_NOT_FOUND。 */
  slot(scope: Scope): Slot {
    const slot = this.sessions.get(scope.sessionId);
    if (!slot || slot.scope.workspaceId !== scope.workspaceId) throw new Error('SESSION_NOT_FOUND');
    return slot;
  }

  /** 同一空间内按会话 ID 找本进程持有的句柄；跨空间同名 ID 不会命中。 */
  findSlot(workspaceId: string, conversationId: string): Slot | undefined {
    return this.slots().find(
      (item) =>
        item.scope.workspaceId === workspaceId && item.handle.conversationId === conversationId,
    );
  }

  /**
   * 关闭一个会话槽位。
   * 前置约束：关闭是幂等的，重复调用返回同一个在途关闭。
   * 失败边界：任何一步失败都把槽位标记为 cleanupFailed 并保留登记，名额不归还，新控制连接因此被阻断。
   */
  async close(slot: Slot): Promise<void> {
    if (slot.closing) return slot.closing;
    slot.cleanupFailed = false;
    slot.closing = (async () => {
      this.cancelReclaim(slot);
      this.interactions.abortSlot(slot);
      await slot.handle.dispose();
      await slot.running;
      slot.view?.unsubscribe();
      slot.inspectionStream?.close();
      slot.stopTimeline?.();
      slot.stopInspection?.();
      slot.stopWatches?.();
      await this.host.terminals.closeBySession(
        `native:${slot.scope.workspaceId}:${slot.handle.conversationId}`,
      );
      const conversationId = slot.handle.conversationId;
      this.sessions.delete(slot.scope.sessionId);
      this.remote.delete(slot);
      // 名额到这里才归还：此前任何一步失败都会保留登记，观察方不会提前看到释放。
      this.publish(slot.scope.workspaceId, conversationId, undefined);
      this.runtimeChanged();
    })().catch((error) => {
      slot.closing = undefined;
      slot.cleanupFailed = true;
      this.runtimeChanged();
      throw error;
    });
    this.runtimeChanged();
    return slot.closing;
  }

  /** 失联清理的同步前段：置死、关闭运行时流并撤销全部待结算交互。 */
  beginDisconnect(): void {
    this.disposed = true;
    this.runtimeStream.close();
    this.interactions.abortAll();
    for (const slot of this.remote) this.cancelReclaim(slot);
  }

  /** 失联清理：等待在途打开各奔结果后返回结算列表；HOST_UNAVAILABLE 是打开被失联打断的预期结果。 */
  async settleOpenings(): Promise<PromiseSettledResult<unknown>[]> {
    return await Promise.allSettled([...this.openings.values()]);
  }

  /** 失联清理：关闭全部已登记会话并返回结算列表，不吞掉任何失败。 */
  async closeAll(): Promise<PromiseSettledResult<void>[]> {
    return await Promise.allSettled([...this.sessions.values()].map((slot) => this.close(slot)));
  }
}
