import { describe, expect, it, vi } from 'vitest';
import {
  GTD_BUCKET_ORDER,
  StreamCoalescer,
  ThreadStateLedger,
  isTurnCompletionEvent,
  projectGtdBucket,
  projectGtdBuckets,
  resolveSendKey,
} from '../src/index.js';

describe('v0.1.17 M1: ThreadStateLedger 跨端状态不变量', () => {
  it('滞后快照不得删除实时写入消息并触发 VanishGuard，而晚于 liveWrite 的快照或 tombstone 允许合法移除', () => {
    const ledger = new ThreadStateLedger();
    ledger.markLiveWrite('m-live', 2_000);
    ledger.addTombstone('m-deleted', 1_500);

    const onVanish = vi.fn();
    const prev = [{ id: 'm-1' }, { id: 'm-live' }, { id: 'm-deleted' }];
    // requestedAt=1000 早于 m-live 的 liveWrite(2000)：快照缺 m-live 必须保留并触发 VanishGuard
    const staleRes = ledger.reconcileSnapshot(prev, [{ id: 'm-1' }, { id: 'm-deleted' }], {
      requestedAt: 1_000,
      onVanishDetected: onVanish,
    });
    expect(staleRes.messages.map((m) => m.id)).toEqual(['m-1', 'm-live']);
    expect(staleRes.vanishGuardTriggered).toBe(true);
    expect(staleRes.preservedIds).toEqual(['m-live']);
    expect(onVanish).toHaveBeenCalledWith(['m-live']);

    // requestedAt=3000 晚于 m-live 的 liveWrite(2000)：服务端权威快照排除 m-live 视为合法（如切分支）
    const freshRes = ledger.reconcileSnapshot(prev, [{ id: 'm-1' }], {
      requestedAt: 3_000,
    });
    expect(freshRes.messages.map((m) => m.id)).toEqual(['m-1']);
    expect(freshRes.vanishGuardTriggered).toBe(false);
  });

  it('乐观气泡与服务端落盘行共享 SendKey 时平滑替换、不触发 VanishGuard，且 reset 广播不触发回合完成', () => {
    const ledger = new ThreadStateLedger();
    const optMsg = { id: 'opt-1', optimisticId: 'send-abc' };
    const serverMsg = { id: 'srv-99', optimisticId: 'send-abc' };
    expect(resolveSendKey(optMsg)).toBe('send-abc');
    expect(resolveSendKey(serverMsg)).toBe('send-abc');
    expect(resolveSendKey({ id: 'plain-1' })).toBe('plain-1');

    ledger.markLiveWrite('opt-1', 2_000);
    const merged = ledger.reconcileSnapshot([optMsg], [serverMsg], { requestedAt: 1_000 });
    expect(merged.messages).toEqual([serverMsg]);
    expect(merged.vanishGuardTriggered).toBe(false);

    expect(isTurnCompletionEvent({ reason: 'reset' })).toBe(false);
    expect(isTurnCompletionEvent({ reason: 'normal' })).toBe(true);
    expect(isTurnCompletionEvent({})).toBe(true);

    const meta = ledger.applyMetadataPatch({ title: 'old', messages: [serverMsg] }, {
      title: 'new',
      messages: [],
    } as unknown as { title: string });
    expect(meta.title).toBe('new');
    expect(meta.messages).toEqual([serverMsg]);
  });
});

describe('v0.1.17 M1: StreamCoalescer Leading + Trailing 合流', () => {
  it('空闲首帧立即同步 flush，冷却期内合流，flushNow 在回合结束前同步排空', () => {
    const flushed: (readonly string[])[] = [];
    const timers: Array<() => void> = [];
    const coalescer = new StreamCoalescer<string>({
      windowMs: 60,
      onFlush: (batch) => flushed.push(batch),
      scheduleTimer: (cb) => {
        timers.push(cb);
        return timers.length;
      },
      clearTimer: () => {},
    });

    coalescer.push('A');
    expect(flushed).toEqual([['A']]);

    coalescer.push('B');
    coalescer.push('C');
    expect(flushed).toEqual([['A']]);

    // 触发 trailing 窗口
    timers.shift()?.();
    expect(flushed).toEqual([['A'], ['B', 'C']]);

    coalescer.push('D');
    coalescer.flushNow();
    expect(flushed).toEqual([['A'], ['B', 'C'], ['D']]);
    coalescer.dispose();
  });
});

describe('v0.1.17 M1/M2: GTD 6 桶纯投影不变量', () => {
  it('needs-you 压过置顶与已结清；已结清会话有新活动自动复活；snooze 到期回落 active', () => {
    const now = 10_000;
    // 已结清且置顶，但触发待审批 → 强制进 needs-you
    expect(
      projectGtdBucket(
        { sessionId: 's1', pinned: true, hasPendingApproval: true, lastActivityAt: 5_000 },
        { settledAt: 6_000, viewedAt: 6_000 },
        now,
      ).bucket,
    ).toBe('needs-you');

    // 已结清且无新活动 → settled 且不标未读
    const settled = projectGtdBucket(
      { sessionId: 's2', lastActivityAt: 5_000 },
      { settledAt: 6_000, viewedAt: 4_000 },
      now,
    );
    expect(settled.bucket).toBe('settled');
    expect(settled.unread).toBe(false);

    // 已结清但出现晚于 settledAt 的新活动 → 自动复活回 active 且标未读
    const revived = projectGtdBucket(
      { sessionId: 's3', lastActivityAt: 7_000 },
      { settledAt: 6_000, viewedAt: 6_000 },
      now,
    );
    expect(revived.bucket).toBe('active');
    expect(revived.unread).toBe(true);

    // snooze 未到期 → snoozed；到期 → active
    expect(
      projectGtdBucket({ sessionId: 's4', lastActivityAt: 5_000 }, { snoozeUntil: 20_000 }, now)
        .bucket,
    ).toBe('snoozed');
    expect(
      projectGtdBucket({ sessionId: 's4', lastActivityAt: 5_000 }, { snoozeUntil: 9_000 }, now)
        .bucket,
    ).toBe('active');

    const grouped = projectGtdBuckets(
      [
        { sessionId: 'a', lastActivityAt: 100 },
        { sessionId: 'b', running: true, lastActivityAt: 200 },
        { sessionId: 'c', hasError: true, lastActivityAt: 50 },
      ],
      {},
      now,
    );
    expect(GTD_BUCKET_ORDER[0]).toBe('needs-you');
    expect(grouped['needs-you'].map((x) => x.sessionId)).toEqual(['c']);
    expect(grouped.working.map((x) => x.sessionId)).toEqual(['b']);
    expect(grouped.active.map((x) => x.sessionId)).toEqual(['a']);
  });
});
