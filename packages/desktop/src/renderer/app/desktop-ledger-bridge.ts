/**
 * @fileoverview 桌面渲染层 `ThreadStateLedger` + `StreamCoalescer` 桥接适配器。
 *
 * 设计约束：
 * - 复用 `@kiturone/kapibala-client` 零依赖账本与 60ms Leading+Trailing 流式合流器；
 * - 按 `sessionId` 隔离每个会话的状态账本与合流器，为断连重连提供防消失保底（`VanishGuard`）。
 */

import {
  type LedgerMessage,
  StreamCoalescer,
  ThreadStateLedger,
  resolveSendKey,
} from '@kiturone/kapibala-client';

export { resolveSendKey };

/** 桌面会话状态账本与流式合流控制器（按 `sessionId` 隔离）。 */
export class DesktopLedgerBridge {
  private latest?: StreamCoalescer<() => void>;
  private subscription?: string;
  private readonly ledgers = new Map<string, ThreadStateLedger>();
  private readonly coalescers = new Map<string, StreamCoalescer<string>>();
  private readonly onVanishGuard?: (info: {
    readonly sessionId: string;
    readonly lostCount: number;
  }) => void;
  private readonly coalesceWindowMs: number;

  constructor(options?: {
    readonly onVanishGuard?: (info: {
      readonly sessionId: string;
      readonly lostCount: number;
    }) => void;
    readonly coalesceWindowMs?: number;
  }) {
    this.onVanishGuard = options?.onVanishGuard;
    this.coalesceWindowMs = options?.coalesceWindowMs ?? 60;
  }

  private ledgerFor(sessionId: string): ThreadStateLedger {
    let ledger = this.ledgers.get(sessionId);
    if (!ledger) {
      ledger = new ThreadStateLedger();
      this.ledgers.set(sessionId, ledger);
    }
    return ledger;
  }

  /** 记录客户端乐观/实时写入，防止较早发起的快照拉取覆盖最新消息。 */
  markLiveWrite(sessionId: string, messageId: string, timestamp = Date.now()): void {
    this.ledgerFor(sessionId).markLiveWrite(messageId, timestamp);
  }

  /** 标记显式删除/重试/回滚墓碑（Proof-of-Removal）。 */
  addTombstone(sessionId: string, messageId: string, timestamp = Date.now()): void {
    this.ledgerFor(sessionId).addTombstone(messageId, timestamp);
  }

  /** 以请求前时间戳 `requestedAt` 安全合流服务端快照，杜绝消息闪烁或意外消失。 */
  reconcileSnapshot<T extends LedgerMessage>(
    sessionId: string,
    local: readonly T[],
    incoming: readonly T[],
    requestedAt: number,
  ): readonly T[] {
    const res = this.ledgerFor(sessionId).reconcileSnapshot(local, incoming, {
      requestedAt,
      onVanishDetected: (preservedIds) => {
        this.onVanishGuard?.({ sessionId, lostCount: preservedIds.length });
      },
    });
    return res.messages;
  }

  /** 按 60ms Leading+Trailing 窗口合流指定会话的文本增量，回合结束前可调用 `flushStream` 同步刷空。 */
  pushStreamDelta(sessionId: string, delta: string, onFlush: (merged: string) => void): void {
    let coalescer = this.coalescers.get(sessionId);
    if (!coalescer) {
      coalescer = new StreamCoalescer<string>({
        windowMs: this.coalesceWindowMs,
        onFlush: (batch) => onFlush(batch.join('')),
      });
      this.coalescers.set(sessionId, coalescer);
    }
    coalescer.push(delta);
  }

  /** 全量推送已包含之前文本，只发布窗口内最后一次更新，切换订阅时丢弃旧回调。 */
  pushSnapshot(id: string, commit: () => void) {
    if (!this.latest || this.subscription !== id) {
      this.latest?.dispose();
      this.subscription = id;
      this.latest = new StreamCoalescer({
        windowMs: this.coalesceWindowMs,
        onFlush: (batch) => batch.at(-1)?.(),
      });
    }
    this.latest.push(commit);
  }
  /** 在回合结束或切换会话前同步刷空待提交增量并释放计时器。 */
  flushStream(sessionId: string): void {
    if (this.subscription === sessionId) this.latest?.flushNow();
    this.coalescers.get(sessionId)?.flushNow();
  }

  /** 释放全部合流器定时器（组件卸载或窗口关闭时调用）。 */
  dispose(): void {
    for (const coalescer of this.coalescers.values()) {
      coalescer.dispose();
    }
    this.latest?.dispose();
    this.latest = undefined;
    this.ledgers.clear();
    this.coalescers.clear();
  }
}
