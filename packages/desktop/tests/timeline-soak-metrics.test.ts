import { REMOTE_EVENTS, type TimelineItem } from '@kiturone/kapibala-protocol/remote';
import { describe, expect, it } from 'vitest';
import { TimelineCoalescer } from '../src/daemon/timeline/coalescer.js';
import { type TimelineDeliveryPeer, TimelineSubscriptionHub } from '../src/daemon/timeline/hub.js';
import { StatefulBlockRedactor } from '../src/daemon/timeline/redactor.js';
import { MAX_LOGICAL_PAGE_BYTES, TimelineStore } from '../src/daemon/timeline/store.js';

class MetricsPeer implements TimelineDeliveryPeer {
  buffered = 0;
  readonly deltas: Array<{ bytes: number; seq: number; items: TimelineItem[] }> = [];
  readonly resyncs: number[] = [];
  private readonly drains = new Set<() => void>();

  constructor(public readonly peerId: string) {}

  bufferedBytes(): number {
    return this.buffered;
  }

  canAccept(estimatedBytes: number): boolean {
    return this.buffered + estimatedBytes <= 512 * 1024;
  }

  onDrain(listener: () => void): () => void {
    this.drains.add(listener);
    return () => this.drains.delete(listener);
  }

  emit(method: string, _subscriptionId: string, seq: number | null, params: unknown): void {
    const bytes = Buffer.byteLength(JSON.stringify(params), 'utf8');
    if (method === REMOTE_EVENTS.timelineDelta && seq !== null) {
      const p = params as { items: TimelineItem[] };
      this.deltas.push({ bytes, seq, items: p.items });
    } else if (method === REMOTE_EVENTS.timelineResyncRequired) {
      const p = params as { latestSeq: number };
      this.resyncs.push(p.latestSeq);
    }
  }

  drain(): void {
    this.buffered = 0;
    for (const l of [...this.drains]) l();
  }
}

describe('§6.1 长稳与性能口径验收测试', () => {
  it('连续增量帧均值 < 2 KiB、逻辑页 <= 512 KiB、落后 1 MiB 恢复后 5s 内追平且零遗漏零敏感残片', async () => {
    const store = new TimelineStore();
    const hub = new TimelineSubscriptionHub(store, { checkIntervalMs: 10_000 });
    const redactorFast = new StatefulBlockRedactor();
    const redactorSlow = new StatefulBlockRedactor();

    const fastPeer = new MetricsPeer('fast');
    const slowPeer = new MetricsPeer('slow');

    hub.subscribe({
      sessionId: 'soak-1',
      subject: 'fast',
      projectionId: 'remote:v2',
      peer: fastPeer,
      projectItem: (it) => redactorFast.projectItem(it),
    });
    const slowSub = hub.subscribe({
      sessionId: 'soak-1',
      subject: 'slow',
      projectionId: 'remote:v2',
      peer: slowPeer,
      projectItem: (it) => redactorSlow.projectItem(it),
    });

    // 1. 模拟高频连续审查输出（含敏感密钥与路径），验证 60ms Coalescer 下实时增量帧均值 < 2 KiB
    let now = 1000;
    const coalescer = new TimelineCoalescer(
      (records) => {
        const committed = store.commit('soak-1', records);
        hub.publishCommit({ sessionId: 'soak-1', ...committed });
      },
      { windowMs: 60, now: () => now },
    );

    // 模拟 400 次实时片段（每 60ms 刷新一次，每次约 200B，含敏感串验证脱敏）
    for (let i = 0; i < 400; i++) {
      now += 65;
      coalescer.push({
        sessionId: 'soak-1',
        epoch: 1,
        turnId: 'turn-soak',
        kind: 'assistant_delta',
        messageId: 'msg-1',
        blockId: `blk-${i}`,
        text: `review-line-${i} token=sk-secret1234567890 path=C:\\Users\\alice\\repo\\a.ts\n`,
      });
    }
    await coalescer.flush();

    const avgBytes =
      fastPeer.deltas.reduce((sum, d) => sum + d.bytes, 0) / Math.max(1, fastPeer.deltas.length);
    expect(avgBytes).toBeLessThan(2048);

    // 2. 人为暂停慢端并累计约 1 MiB 落后数据，健康快端不得断连
    slowPeer.buffered = 600 * 1024;
    const slowSeqBeforePause = slowPeer.deltas[slowPeer.deltas.length - 1]?.seq ?? 0;
    const chunk4k = 'A'.repeat(4096);
    for (let i = 0; i < 260; i++) {
      const committed = store.commit('soak-1', [
        {
          sessionId: 'soak-1',
          epoch: 1,
          turnId: 'turn-lag',
          kind: 'assistant_delta',
          messageId: 'msg-lag',
          blockId: `lag-${i}`,
          text: chunk4k,
          createdAt: 10_000 + i,
        },
      ]);
      hub.publishCommit({ sessionId: 'soak-1', ...committed });
    }

    // 快端全部实时收齐，慢端被背压隔离
    expect(fastPeer.deltas[fastPeer.deltas.length - 1]?.seq).toBe(store.headOf('soak-1').headSeq);
    expect(slowPeer.deltas[slowPeer.deltas.length - 1]?.seq).toBe(slowSeqBeforePause);

    // 3. 恢复慢端供给，验证 5s 内追平、每逻辑页 <= 512 KiB、且零遗漏零重复零敏感残片
    const catchupStart = Date.now();
    slowPeer.drain();
    expect(slowPeer.resyncs).toHaveLength(1);

    const recovered: TimelineItem[] = [];
    let pageToken: string | undefined;
    let afterSeq = slowSeqBeforePause;
    const redactorFetch = new StatefulBlockRedactor();
    do {
      const page = store.fetch({
        subject: 'slow',
        sessionId: 'soak-1',
        projectionId: 'remote:v2',
        epoch: 1,
        ...(pageToken ? { pageToken } : { afterSeq }),
        projectItem: (it) => redactorFetch.projectItem(it),
      });
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(
        MAX_LOGICAL_PAGE_BYTES,
      );
      recovered.push(...page.items);
      if (page.mode === 'delta') afterSeq = page.throughSeq;
      pageToken = page.nextPageToken;
    } while (pageToken);

    const resumeResult = hub.resume({
      subscriptionId: slowSub.subscriptionId,
      epoch: 1,
      throughSeq: afterSeq,
    });
    const elapsedMs = Date.now() - catchupStart;

    expect(resumeResult).toEqual({ status: 'live', headSeq: store.headOf('soak-1').headSeq });
    expect(elapsedMs).toBeLessThan(5_000);
    expect(recovered).toHaveLength(260);
    // 校验无任何敏感残片泄露
    const allFastText = fastPeer.deltas.flatMap((d) => d.items.map((it) => it.text ?? '')).join('');
    expect(allFastText).not.toContain('sk-secret1234567890');
    expect(allFastText).not.toContain('C:\\Users\\alice');

    await coalescer.close();
    hub.close();
  });
});
