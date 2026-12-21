import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REMOTE_EVENTS } from '@kiturone/kapibala-protocol/remote';
import { afterEach, describe, expect, it } from 'vitest';
import { OperationLedger } from '../src/daemon/operation-ledger.js';
import { type CoalescedRecord, TimelineCoalescer } from '../src/daemon/timeline/coalescer.js';
import { type TimelineDeliveryPeer, TimelineSubscriptionHub } from '../src/daemon/timeline/hub.js';
import { StatefulBlockRedactor } from '../src/daemon/timeline/redactor.js';
import { MAX_LOGICAL_PAGE_BYTES, TimelineStore } from '../src/daemon/timeline/store.js';

const tempDirs: string[] = [];
const closeables: Array<{ close(): void }> = [];
function track<T extends { close(): void }>(resource: T): T {
  closeables.push(resource);
  return resource;
}
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kapibala-timeline-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (closeables.length > 0) {
    closeables.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

class MockDeliveryPeer implements TimelineDeliveryPeer {
  buffered = 0;
  readonly events: Array<{
    method: string;
    subscriptionId: string;
    seq: number | null;
    params: unknown;
  }> = [];
  private readonly drainListeners = new Set<() => void>();

  constructor(public readonly peerId: string) {}

  bufferedBytes(): number {
    return this.buffered;
  }

  canAccept(estimatedBytes: number): boolean {
    return this.buffered + estimatedBytes <= 512 * 1024;
  }

  onDrain(listener: () => void): () => void {
    this.drainListeners.add(listener);
    return () => this.drainListeners.delete(listener);
  }

  emit(method: string, subscriptionId: string, seq: number | null, params: unknown): void {
    this.events.push({ method, subscriptionId, seq, params });
  }

  triggerDrain(): void {
    this.buffered = 0;
    for (const l of [...this.drainListeners]) l();
  }
}

describe('M2 Timeline Coalescer、有状态跨片脱敏、分页背压与操作回执', () => {
  it('合并到字节上限时只能保留连续前缀，不得跳过中间码点再拼尾部', async () => {
    const rows: CoalescedRecord[] = [];
    const stream = new TimelineCoalescer(
      (batch) => {
        rows.push(...batch);
      },
      { now: () => 1 },
    );
    const base = { sessionId: 's', epoch: 1, turnId: 't', kind: 'assistant_delta' as const };
    const prefix = 'a'.repeat(256 * 1024 - 1);
    for (const text of ['first', prefix, '中', 'b']) stream.push({ ...base, text });
    await stream.close();
    expect(rows[1]?.truncated).toBe(true);
    expect(rows[1]?.text?.length).toBe(prefix.length);
    expect(rows[1]?.text).toBe(prefix);
  });

  it('全局淘汰后先追加再读取，仍须从权威历史重建，重启也不能把残片当基线', () => {
    const persistDir = makeTempDir();
    const store = track(new TimelineStore({ persistDir, globalQuotaBytes: 300 }));
    const row = {
      sessionId: 'a',
      epoch: 1,
      turnId: 't',
      kind: 'assistant_delta' as const,
      createdAt: 1,
      text: 'x'.repeat(100),
    };
    store.commit('a', [row]);
    store.commit('b', [{ ...row, sessionId: 'b' }]);
    store.commit('a', [{ ...row, text: 'tail' }]);
    const request = { sessionId: 'a', subject: 'local', projectionId: 'p' };
    expect(() => store.fetch(request)).toThrow('TIMELINE_REBUILD_REQUIRED');
    store.close();
    const reopened = track(new TimelineStore({ persistDir }));
    reopened.registerRebuilder('a', () => {
      reopened.commit('a', [{ ...row, epoch: 2, text: 'restored' }]);
    });
    expect(reopened.fetch(request)).toMatchObject({ epoch: 2, items: [{ text: 'restored' }] });
  });

  it('60ms Coalescer：首片即发、窗口内合并同块文本、终态先 flush 并丢弃旧代迟到项', async () => {
    const batches: CoalescedRecord[][] = [];
    let clock = 1000;
    const coalescer = new TimelineCoalescer(
      (records) => {
        batches.push([...records]);
      },
      { windowMs: 60, now: () => clock },
    );

    // 首片立即提交
    coalescer.push({
      sessionId: 's1',
      epoch: 1,
      turnId: 't1',
      kind: 'assistant_delta',
      messageId: 'm1',
      blockId: 'b1',
      text: 'A',
    });
    // 窗口内连续两片合并
    clock += 10;
    coalescer.push({
      sessionId: 's1',
      epoch: 1,
      turnId: 't1',
      kind: 'assistant_delta',
      messageId: 'm1',
      blockId: 'b1',
      text: 'B',
    });
    clock += 10;
    coalescer.push({
      sessionId: 's1',
      epoch: 1,
      turnId: 't1',
      kind: 'assistant_delta',
      messageId: 'm1',
      blockId: 'b1',
      text: 'C',
    });
    // 终态先刷出缓冲再提交终态
    coalescer.push({
      sessionId: 's1',
      epoch: 1,
      turnId: 't1',
      kind: 'turn_settled',
    });

    // 换代后旧代输出必须被丢弃
    coalescer.setEpoch(2);
    coalescer.push({
      sessionId: 's1',
      epoch: 1,
      turnId: 't1',
      kind: 'assistant_delta',
      messageId: 'm1',
      blockId: 'b1',
      text: 'STALE',
    });

    await coalescer.close();

    expect(batches).toHaveLength(2);
    expect(batches[0]?.[0]?.text).toBe('A');
    expect(batches[1]?.[0]?.text).toBe('BC');
    expect(batches[1]?.[1]?.kind).toBe('turn_settled');
  });

  it('跨片敏感密钥与短绝对路径脱敏：拼接后不遗漏敏感残片', () => {
    const redactor = new StatefulBlockRedactor();
    const p1 = redactor.projectItem({
      sessionId: 's1',
      epoch: 1,
      seq: 1,
      itemIndex: 0,
      turnId: 't1',
      kind: 'assistant_delta',
      messageId: 'm1',
      blockId: 'b1',
      text: 'key=sk-1234',
      createdAt: 1,
    });
    const p2 = redactor.projectItem({
      sessionId: 's1',
      epoch: 1,
      seq: 2,
      itemIndex: 0,
      turnId: 't1',
      kind: 'assistant_delta',
      messageId: 'm1',
      blockId: 'b1',
      text: '567890abcdef at C:\\Users\\a\\secret.txt',
      createdAt: 2,
      terminal: true,
    });
    expect(p1.text).not.toContain('sk-1234');
    expect(p2.text).toContain('[REDACTED]');
    expect(p2.text).toContain('[REDACTED_PATH]');
    expect(p2.text).not.toContain('567890abcdef');
    expect(p2.text).not.toContain('C:\\Users\\a');
  });

  it('单回合超大内容（18 × 250 KiB）按 512 KiB 逻辑页拆页，且不出现空页死循环', () => {
    const store = new TimelineStore();
    const bigText = 'x'.repeat(250 * 1024);
    for (let i = 0; i < 18; i++) {
      store.commit('s-big', [
        {
          sessionId: 's-big',
          epoch: 1,
          turnId: 't-big',
          kind: 'assistant_delta',
          messageId: 'm1',
          blockId: `b-${i}`,
          text: bigText,
          createdAt: i + 1,
        },
      ]);
    }

    let pageToken: string | undefined;
    let totalItems = 0;
    let pages = 0;
    do {
      const page = store.fetch({
        subject: 'local',
        sessionId: 's-big',
        projectionId: 'p-local',
        ...(pageToken ? { pageToken } : {}),
      });
      pages += 1;
      expect(page.items.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(
        MAX_LOGICAL_PAGE_BYTES,
      );
      totalItems += page.items.length;
      pageToken = page.nextPageToken;
    } while (pageToken);

    expect(totalItems).toBe(18);
    expect(pages).toBeGreaterThanOrEqual(9);
  });

  it('快慢两端背压隔离 + 末帧暂停且后续无新输出时 drain 触发一次 resyncRequired 并恢复 live', () => {
    const store = new TimelineStore();
    const hub = new TimelineSubscriptionHub(store, { checkIntervalMs: 10_000 });
    const fastPeer = new MockDeliveryPeer('fast');
    const slowPeer = new MockDeliveryPeer('slow');

    const fastSub = hub.subscribe({
      sessionId: 's-bp',
      subject: 'fast',
      projectionId: 'p1',
      peer: fastPeer,
    });
    const slowSub = hub.subscribe({
      sessionId: 's-bp',
      subject: 'slow',
      projectionId: 'p1',
      peer: slowPeer,
    });

    // 人为令慢端超过高水位（512 KiB）
    slowPeer.buffered = 600 * 1024;
    const commit1 = store.commit('s-bp', [
      {
        sessionId: 's-bp',
        epoch: 1,
        turnId: 't1',
        kind: 'assistant_delta',
        messageId: 'm1',
        blockId: 'b1',
        text: 'last-frame',
        createdAt: 1,
      },
    ]);
    hub.publishCommit({ sessionId: 's-bp', ...commit1 });

    // 快端正常收到实时增量，慢端被隔离暂停
    expect(fastPeer.events.some((e) => e.method === REMOTE_EVENTS.timelineDelta)).toBe(true);
    expect(slowPeer.events).toHaveLength(0);

    // 此后再无任何新输出：慢端排空后必须且仅收到一次 timeline.resyncRequired
    slowPeer.triggerDrain();
    slowPeer.triggerDrain();
    const resyncs = slowPeer.events.filter(
      (e) => e.method === REMOTE_EVENTS.timelineResyncRequired,
    );
    expect(resyncs).toHaveLength(1);
    expect(resyncs[0]?.params).toEqual({ sessionId: 's-bp', epoch: 1, latestSeq: 1 });

    // 客户端报出未来水位时不能误判已追平。
    expect(
      hub.resume({ subscriptionId: slowSub.subscriptionId, epoch: 1, throughSeq: 2 }),
    ).toMatchObject({ status: 'reset', headSeq: 1 });
    // 慢端追页后提交 timeline.resume 切回 live
    const resumed = hub.resume({
      subscriptionId: slowSub.subscriptionId,
      epoch: 1,
      throughSeq: 1,
    });
    expect(resumed).toEqual({ status: 'live', headSeq: 1 });

    // 换代后即使没有新输出也要通知 timeline.invalidated
    store.bumpEpoch('s-bp');
    hub.invalidateSession('s-bp', 'epoch_changed');
    expect(fastPeer.events.some((e) => e.method === REMOTE_EVENTS.timelineInvalidated)).toBe(true);
    expect(fastSub.subscriptionId).toBeTruthy();

    hub.close();
  });

  it('OperationLedger 幂等去重、异摘要冲突拒绝、未决不淘汰且重启可查', () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'ops.sqlite');
    const ledger = track(new OperationLedger({ persistFile: file, capacity: 2 }));

    const r1 = ledger.register({
      subject: 'dev-1',
      workspaceId: 'ws-1',
      sessionId: 's-1',
      epoch: 1,
      operationId: 'op-1',
      method: 'message.send',
      params: { text: 'hello' },
    });
    expect(r1.duplicate).toBe(false);

    // 同键同摘要幂等返回既有回执
    const r1Dup = ledger.register({
      subject: 'dev-1',
      workspaceId: 'ws-1',
      sessionId: 's-1',
      epoch: 1,
      operationId: 'op-1',
      method: 'message.send',
      params: { text: 'hello' },
    });
    expect(r1Dup.duplicate).toBe(true);

    // 同键异摘要抛 OPERATION_CONFLICT
    expect(() =>
      ledger.register({
        subject: 'dev-1',
        workspaceId: 'ws-1',
        sessionId: 's-1',
        epoch: 1,
        operationId: 'op-1',
        method: 'message.send',
        params: { text: 'tampered' },
      }),
    ).toThrow('OPERATION_CONFLICT');

    // 占满容量且均为未决（accepted）时，新请求必须报 OPERATION_LIMIT（绝不淘汰未决）
    ledger.register({
      subject: 'dev-1',
      workspaceId: 'ws-1',
      sessionId: 's-1',
      epoch: 1,
      operationId: 'op-2',
      method: 'message.send',
      params: { text: 'second' },
    });
    expect(() =>
      ledger.register({
        subject: 'dev-1',
        workspaceId: 'ws-1',
        sessionId: 's-1',
        epoch: 1,
        operationId: 'op-3',
        method: 'message.send',
        params: { text: 'third' },
      }),
    ).toThrow('OPERATION_LIMIT');

    // 结算 op-1 后模拟重启，新实例仍可查到回执
    ledger.settle(r1.receipt.key, { status: 'completed', result: { ok: true } });
    const reloaded = track(new OperationLedger({ persistFile: file, capacity: 2 }));
    expect(reloaded.get('op-1', 'dev-1')?.status).toBe('completed');
  });
});

it('压缩移动数组起点时按已读水位续页，首条超大 JSON 退化为有界摘要', () => {
  const store = new TimelineStore();
  const request = { sessionId: 's', subject: 'local', projectionId: 'local', limit: 1 };
  const item = {
    sessionId: 's',
    turnId: 't',
    epoch: 1,
    kind: 'user_message' as const,
    text: 'ok',
    createdAt: 1,
  };
  store.commit('s', Array(10000).fill(item));
  const first = store.fetch(request);
  store.commit('s', [item]);
  const next = store.fetch({ ...request, pageToken: first.nextPageToken });
  expect(next.items[0]?.seq).toBe(2);
  store.commit('big', [{ ...item, sessionId: 'big', text: '\n'.repeat(256 * 1024) }]);
  const result = store.fetch({ ...request, sessionId: 'big' });
  expect(result.items[0]?.truncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(MAX_LOGICAL_PAGE_BYTES);
});

it('SQLite 持久化故障时内存水位、代际和回执均保持不变，恢复后可重新登记', () => {
  const persistDir = makeTempDir();
  const db = track(new TimelineStore({ persistDir }));
  const ledger = track(
    new OperationLedger({ persistFile: path.join(persistDir, 'ledger.sqlite') }),
  );
  const input = {
    subject: 'device',
    workspaceId: 'ws',
    sessionId: 's',
    epoch: 1,
    method: 'message.send',
    params: { subscriptionId: 'before', text: 'test' },
    operationId: 'op',
  };
  db.close();
  expect(db.headOf('s')).toEqual({ epoch: 1, headSeq: 0 });
  const freshDb = track(new TimelineStore({ persistDir }));
  freshDb.commit('s', [
    { sessionId: 's', epoch: 1, kind: 'user_message', turnId: 't', createdAt: 1 },
  ]);
  expect(freshDb.headOf('s')).toEqual({ epoch: 1, headSeq: 1 });
  expect(ledger.register(input).duplicate).toBe(false);
  expect(
    ledger.register({ ...input, params: { ...input.params, subscriptionId: 'after' } }).duplicate,
  ).toBe(true);
});

it('订阅随连接释放，即使窗口身份相同也不能跨连接使用', () => {
  const hub = new TimelineSubscriptionHub(new TimelineStore());
  const first = new MockDeliveryPeer('local');
  try {
    const sub = hub.subscribe({ sessionId: 's', subject: 'local', projectionId: 'p', peer: first });
    expect(() => hub.authorize(new MockDeliveryPeer('local'), sub.subscriptionId)).toThrow(
      'SUBSCRIPTION_UNKNOWN',
    );
    expect(() => hub.authorize(first, sub.subscriptionId, 'other')).toThrow('SUBSCRIPTION_UNKNOWN');
    hub.disconnect(first);
    expect(hub.activeSessionCount()).toBe(0);
  } finally {
    hub.close();
  }
});

it('账本损坏时保留原文件并拒绝重新受理可能已经执行的操作', () => {
  // 截断成 1 字节的旧 JSON 账本在 unix VFS 下会被 SQLite 当作空库，必须由打开前的文件头校验拒绝。
  const corrupted: Array<[string, Buffer]> = [
    ['one-byte', Buffer.from('{')],
    ['truncated-json', Buffer.from('{"v":1,"records":[')],
    ['page-garbage', Buffer.alloc(4096, 0x2e)],
  ];
  for (const [name, content] of corrupted) {
    const persistFile = path.join(makeTempDir(), `${name}.sqlite`);
    fs.writeFileSync(persistFile, content);
    const ledger = track(new OperationLedger({ persistFile }));
    expect(() =>
      ledger.register({
        subject: 'device',
        workspaceId: 'ws',
        sessionId: 's',
        epoch: 1,
        method: 'message.send',
        params: { text: 'test' },
        operationId: 'op',
      }),
    ).toThrow('REMOTE_STORAGE_UNAVAILABLE');
    expect(fs.readFileSync(persistFile)).toEqual(content);
  }
});

it('空账本文件视为新库而非损坏', () => {
  const persistFile = path.join(makeTempDir(), 'operations.sqlite');
  fs.writeFileSync(persistFile, '');
  const input = {
    subject: 'device',
    workspaceId: 'ws',
    sessionId: 's',
    epoch: 1,
    method: 'message.send',
    params: { text: 'test' },
    operationId: 'op',
  };
  const first = track(new OperationLedger({ persistFile }));
  expect(first.register(input).duplicate).toBe(false);
  first.close();
  expect(track(new OperationLedger({ persistFile })).register(input).duplicate).toBe(true);
});

it('冷会话被淘汰后不可用空视图确认成功，重启后从权威历史换代重建', () => {
  const persistDir = makeTempDir();
  const store = track(new TimelineStore({ persistDir, globalQuotaBytes: 300 }));
  const row = {
    sessionId: 's',
    turnId: 't',
    epoch: 1,
    kind: 'user_message' as const,
    text: 'a'.repeat(100),
    createdAt: 1,
  };
  store.commit('s', [row]);
  store.commit('other', [{ ...row, sessionId: 'other' }]);
  const request = { sessionId: 's', subject: 'window', projectionId: 'local' };
  const reloaded = track(new TimelineStore({ persistDir }));
  expect(() => reloaded.fetch(request)).toThrow('TIMELINE_REBUILD_REQUIRED');
  const clear = reloaded.registerRebuilder('s', () => {
    reloaded.commit('s', [{ ...row, epoch: 2, text: 'restored' }]);
  });
  expect(reloaded.fetch(request)).toMatchObject({
    mode: 'reset',
    epoch: 2,
    items: [{ text: 'restored' }],
  });
  clear();
});

it('SQLite WAL 增量提交、重启恢复并支持继续写入与换代', () => {
  const persistDir = makeTempDir();
  const store = track(new TimelineStore({ persistDir }));
  const row = {
    sessionId: 's',
    turnId: 't',
    epoch: 1,
    kind: 'user_message' as const,
    text: '你好',
    createdAt: 1,
  };
  store.commit('s', [row]);
  store.commit('s', [row, row]);
  store.close();
  const restored = track(new TimelineStore({ persistDir }));
  expect(restored.headOf('s')).toEqual({ epoch: 1, headSeq: 3 });
  restored.commit('s', [row]);
  restored.close();
  const again = track(new TimelineStore({ persistDir }));
  expect(
    again.fetch({ sessionId: 's', subject: 'local', projectionId: 'p' }).items.map((it) => it.seq),
  ).toEqual([1, 2, 3, 4]);
  again.bumpEpoch('s');
  again.close();
  expect(track(new TimelineStore({ persistDir })).headOf('s')).toEqual({ epoch: 2, headSeq: 0 });
});
