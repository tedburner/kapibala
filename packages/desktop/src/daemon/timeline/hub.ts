import { randomUUID } from 'node:crypto';
import {
  REMOTE_EVENTS,
  type TimelineItem,
  type TimelineResumeResult,
  type TimelineSubscribeResult,
} from '@kiturone/kapibala-protocol/remote';
import type { TimelineAuditLogger } from './audit.js';
import type { TimelineStore } from './store.js';

/** 默认背压高水位（512 KiB）与低水位（256 KiB）。 */
export const DEFAULT_HIGH_WATER_MARK = 512 * 1024;
export const DEFAULT_LOW_WATER_MARK = 256 * 1024;

/** 单条订阅对底层连接的抽象（同时适配本机回环 WS、直连 Noise 与 Relay 子流）。 */
export interface TimelineDeliveryPeer {
  readonly peerId: string;
  /** 查询当前底层待写/在途字节数。 */
  bufferedBytes(): number;
  /** 在分片/加密前判定是否允许接纳预计字节数。 */
  canAccept(estimatedBytes: number): boolean;
  /** 订阅底层排空或信用额度恢复通知。 */
  onDrain(listener: () => void): () => void;
  /** 投递一条已通过准入检查的事件。 */
  emit(method: string, subscriptionId: string, seq: number | null, params: unknown): void;
}

interface ActiveSubscription {
  readonly subscriptionId: string;
  readonly sessionId: string;
  readonly subject: string;
  readonly projectionId: string;
  readonly mode: 'live' | 'readonly';
  readonly peer: TimelineDeliveryPeer;
  readonly projectItem?: (item: TimelineItem) => TimelineItem;
  readonly unsubDrain: () => void;
  state: 'live' | 'paused' | 'catchingUp';
  pausedLatestSeq: number;
  resyncSentForPause: boolean;
}

/**
 * 统一增量 Timeline 订阅分发与单连接水位背压控制器。
 *
 * 前置约束：
 * - 在分片、加密与分配 Noise 序号之前调用 `peer.canAccept(estimatedBytes)` 决定是否接纳整条增量；
 * - 慢连接超限时仅将该订阅切为 `paused` 并记录最新水位，绝不阻塞同一会话的健康快端；
 * - 降至低水位后（由 drain 或定时检查驱动，即使后续再无新输出），每次暂停仅发送一次 `timeline.resyncRequired`。
 */
export class TimelineSubscriptionHub {
  private readonly subs = new Map<string, ActiveSubscription>();
  private readonly bySession = new Map<string, Set<ActiveSubscription>>();
  private readonly checkTimer: ReturnType<typeof setInterval>;

  constructor(
    private readonly store: TimelineStore,
    private readonly options?: {
      readonly highWaterMark?: number;
      readonly lowWaterMark?: number;
      readonly checkIntervalMs?: number;
      readonly audit?: TimelineAuditLogger;
    },
  ) {
    const intervalMs = options?.checkIntervalMs ?? 200;
    this.checkTimer = setInterval(() => this.checkPausedRecoveries(), intervalMs);
    this.checkTimer.unref?.();
  }

  /** 登记订阅并在同一串行边界固定 `(subscriptionId, epoch, projectionId, headSeq)`。 */
  subscribe(input: {
    readonly sessionId: string;
    readonly subject: string;
    readonly projectionId: string;
    readonly mode?: 'live' | 'readonly';
    readonly peer: TimelineDeliveryPeer;
    readonly projectItem?: (item: TimelineItem) => TimelineItem;
  }): TimelineSubscribeResult {
    const subscriptionId = randomUUID();
    const { epoch, headSeq } = this.store.headOf(input.sessionId);

    const sub: ActiveSubscription = {
      subscriptionId,
      sessionId: input.sessionId,
      subject: input.subject,
      projectionId: input.projectionId,
      mode: input.mode ?? 'live',
      peer: input.peer,
      projectItem: input.projectItem,
      unsubDrain: () => {},
      state: 'live',
      pausedLatestSeq: headSeq,
      resyncSentForPause: false,
    };
    const mutable = sub as { unsubDrain: () => void };
    mutable.unsubDrain = input.peer.onDrain(() => this.tryResumePaused(sub));

    this.subs.set(subscriptionId, sub);
    let set = this.bySession.get(input.sessionId);
    if (!set) {
      set = new Set();
      this.bySession.set(input.sessionId, set);
    }
    set.add(sub);

    return {
      subscriptionId,
      sessionId: input.sessionId,
      epoch,
      projectionId: input.projectionId,
      headSeq,
    };
  }

  /** 取消订阅并释放 drain 监听。 */
  unsubscribe(subscriptionId: string): boolean {
    const sub = this.subs.get(subscriptionId);
    if (!sub) return false;
    sub.unsubDrain();
    this.subs.delete(subscriptionId);
    const set = this.bySession.get(sub.sessionId);
    if (set) {
      set.delete(sub);
      if (set.size === 0) this.bySession.delete(sub.sessionId);
    }
    return true;
  }

  /** 统计某一会话当前活跃的不同订阅（用于去重计算 `remoteSessions`）。 */
  activeSessionCount(): number {
    return this.bySession.size;
  }

  /**
   * 广播一次已提交的增量；每个订阅独立评估背压与投影，互相隔离。
   */
  publishCommit(input: {
    readonly sessionId: string;
    readonly epoch: number;
    readonly prevSeq: number;
    readonly seq: number;
    readonly items: readonly TimelineItem[];
  }): void {
    const set = this.bySession.get(input.sessionId);
    if (!set || set.size === 0) return;

    const highWater = this.options?.highWaterMark ?? DEFAULT_HIGH_WATER_MARK;
    for (const sub of [...set]) {
      // 候选预热连接以 readonly 模式追页，切回确认前不推送实时增量，避免干扰 Make-before-Break。
      if (sub.mode === 'readonly') {
        sub.pausedLatestSeq = Math.max(sub.pausedLatestSeq, input.seq);
        continue;
      }
      if (sub.state === 'paused') {
        sub.pausedLatestSeq = Math.max(sub.pausedLatestSeq, input.seq);
        continue;
      }
      if (sub.state === 'catchingUp') {
        sub.pausedLatestSeq = Math.max(sub.pausedLatestSeq, input.seq);
        continue;
      }

      const projectedItems = sub.projectItem
        ? input.items.map((item) => sub.projectItem!(item))
        : [...input.items];
      const payload = {
        sessionId: input.sessionId,
        epoch: input.epoch,
        prevSeq: input.prevSeq,
        seq: input.seq,
        items: projectedItems,
      };
      const estimatedBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');

      if (
        projectedItems.length > 40 ||
        sub.peer.bufferedBytes() + estimatedBytes > highWater ||
        !sub.peer.canAccept(estimatedBytes)
      ) {
        sub.state = 'paused';
        sub.pausedLatestSeq = input.seq;
        sub.resyncSentForPause = false;
        continue;
      }

      sub.peer.emit(REMOTE_EVENTS.timelineDelta, sub.subscriptionId, input.seq, payload);
    }
  }

  /** 每个连接拥有独立的订阅集合。断开时同步移除排水回调，迟到的旧连接无法操作新订阅。 */
  disconnect(peer: TimelineDeliveryPeer): void {
    for (const sub of this.subs.values())
      if (sub.peer === peer) this.unsubscribe(sub.subscriptionId);
  }

  /** 回翻协议没有订阅标识，必须从当前连接中查找同会话、同投影的有效订阅。 */
  historySubject(peer: TimelineDeliveryPeer, sessionId: string, projectionId: string) {
    for (const sub of this.bySession.get(sessionId) ?? [])
      if (sub.peer === peer && sub.projectionId === projectionId) return sub.subscriptionId;
    throw new Error('SUBSCRIPTION_UNKNOWN');
  }
  /** 先验证连接、会话与投影归属，再允许取页、恢复或取消，避免订阅标识被当作访问凭据。 */
  authorize(
    peer: TimelineDeliveryPeer,
    id: string,
    sessionId?: string,
    projectionId?: string,
  ): void {
    const sub = this.subs.get(id);
    if (
      !sub ||
      sub.peer !== peer ||
      (sessionId !== undefined && sub.sessionId !== sessionId) ||
      (projectionId !== undefined && sub.projectionId !== projectionId)
    )
      throw new Error('SUBSCRIPTION_UNKNOWN');
  }

  /** 客户端追页后调用 `timeline.resume`，在同一串行边界判断是否追平并切回 `live`。 */
  resume(input: {
    readonly subscriptionId: string;
    readonly epoch: number;
    readonly throughSeq: number;
  }): TimelineResumeResult {
    const sub = this.subs.get(input.subscriptionId);
    if (!sub) throw new Error('SUBSCRIPTION_UNKNOWN');
    const head = this.store.headOf(sub.sessionId);

    if (input.epoch !== head.epoch || input.throughSeq > head.headSeq) {
      return {
        status: 'reset',
        epoch: head.epoch,
        projectionId: sub.projectionId,
        headSeq: head.headSeq,
      };
    }

    if (input.throughSeq < head.headSeq) {
      return { status: 'behind', latestSeq: head.headSeq };
    }

    (sub as { mode: 'live' | 'readonly' }).mode = 'live';
    sub.state = 'live';
    sub.pausedLatestSeq = head.headSeq;
    sub.resyncSentForPause = false;
    return { status: 'live', headSeq: head.headSeq };
  }

  /**
   * 换代、投影变更或撤权时主动推送 `timeline.invalidated`，即使此后没有任何新输出。
   */
  invalidateSession(
    sessionId: string,
    reason: 'epoch_changed' | 'projection_changed' | 'grant_narrowed' | 'session_closed',
  ): void {
    const set = this.bySession.get(sessionId);
    if (!set) return;
    const head = this.store.headOf(sessionId);
    for (const sub of [...set]) {
      sub.peer.emit(REMOTE_EVENTS.timelineInvalidated, sub.subscriptionId, null, {
        sessionId,
        epoch: head.epoch,
        projectionId: sub.projectionId,
        reason,
      });
      if (reason === 'grant_narrowed' || reason === 'session_closed') {
        this.unsubscribe(sub.subscriptionId);
      } else {
        // 换代或投影变更后重置背压水位与暂停状态，防止后续 resyncRequired 下发上一代的旧水位。
        sub.state = 'live';
        sub.pausedLatestSeq = head.headSeq;
        sub.resyncSentForPause = false;
      }
    }
  }

  /** 显式触发一次暂停恢复检查（亦供测试驱动，避免等待定时器）。 */
  checkPausedRecoveries(): void {
    for (const sub of this.subs.values()) {
      if (sub.state === 'paused') {
        this.tryResumePaused(sub);
      }
    }
  }

  /** 释放定时检查器与全部订阅监听。 */
  close(): void {
    clearInterval(this.checkTimer);
    for (const id of [...this.subs.keys()]) {
      this.unsubscribe(id);
    }
  }

  private tryResumePaused(sub: ActiveSubscription): void {
    if (sub.state !== 'paused' || sub.resyncSentForPause) return;
    const lowWater = this.options?.lowWaterMark ?? DEFAULT_LOW_WATER_MARK;
    if (sub.peer.bufferedBytes() > lowWater || !sub.peer.canAccept(1024)) return;

    const head = this.store.headOf(sub.sessionId);
    const latestSeq = Math.max(sub.pausedLatestSeq, head.headSeq);
    sub.resyncSentForPause = true;
    sub.state = 'catchingUp';
    this.options?.audit?.recordResync(sub.sessionId, head.epoch, latestSeq, 'backpressure_drain');
    sub.peer.emit(REMOTE_EVENTS.timelineResyncRequired, sub.subscriptionId, null, {
      sessionId: sub.sessionId,
      epoch: head.epoch,
      latestSeq,
    });
  }
}
