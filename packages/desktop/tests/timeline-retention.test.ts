import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { CoalescedRecord } from '../src/daemon/timeline/coalescer.js';
import { TimelineStore } from '../src/daemon/timeline/store.js';

const block: CoalescedRecord = {
  sessionId: 's',
  epoch: 1,
  turnId: 'turn',
  messageId: 'message',
  blockId: 'answer',
  kind: 'assistant_delta',
  createdAt: 1,
};
const local = { sessionId: 's', subject: 'window', projectionId: 'local' };

it('历史回翻固定原上界，隔离主体和实时恢复游标', () => {
  const store = new TimelineStore();
  try {
    store.commit(
      's',
      Array.from('abcd', (text) => ({ ...block, text })),
    );
    const input = { ...local, epoch: 1, limit: 2 };
    const first = store.history(input);
    expect(first.items.map((i) => i.text)).toEqual(['c', 'd']);
    const before = first.nextBefore;
    expect(before).toBeTruthy();
    expect(() => store.history({ ...input, before, subject: 'other' })).toThrow();
    expect(() => store.history({ ...input, before, projectionId: 'other' })).toThrow();
    expect(() => store.history({ ...input, before: store.fetch(input).nextPageToken })).toThrow();
    store.commit('s', [{ ...block, text: 'e' }]);
    expect(store.history({ ...input, before }).items.map((i) => i.text)).toEqual(['a', 'b']);
    expect(store.headOf('s').headSeq).toBe(5);
    expect(() => store.history({ ...input, epoch: 2 })).toThrow();
  } finally {
    store.close();
  }
});

/** 按真实分页接口拼接正文，兼容存储层压缩和从权威历史重建两种结果。 */
function readAnswer(store: TimelineStore, afterSeq?: number) {
  let page = store.fetch({ ...local, epoch: 1, afterSeq });
  let text = '';
  const tokens = new Set<string>();
  for (;;) {
    for (const item of page.items) if (item.blockId === block.blockId) text += item.text ?? '';
    if (!page.hasMore) return text;
    if (!page.nextPageToken || tokens.has(page.nextPageToken) || tokens.size >= 300) {
      throw new Error('时间线分页未能收敛');
    }
    tokens.add(page.nextPageToken);
    page = store.fetch({ ...local, pageToken: page.nextPageToken });
  }
}

it('权威快照自身超出行数预算后重复读取不会无限换代', () => {
  const store = new TimelineStore();
  try {
    const records = Array(10001).fill({ ...block, kind: 'user_message', text: 'a' });
    store.commit('s', records);
    let rebuilds = 0;
    store.registerRebuilder('s', () => {
      const epoch = 2 + rebuilds++;
      store.commit(
        's',
        records.map((r) => ({ ...r, epoch })),
      );
    });
    const first = store.fetch(local);
    const again = store.fetch(local);
    expect(again.epoch).toBe(first.epoch);
    expect(rebuilds).toBe(1);
  } finally {
    store.close();
  }
});

it('同一消息块超过 10,000 条增量后，从过期游标重连不会缺少首段或重复尾段', () => {
  const store = new TimelineStore();
  const text = `开头${'x'.repeat(9999)}结尾`;
  try {
    store.registerRebuilder('s', () => {
      store.commit('s', [{ ...block, epoch: 2, text }]);
    });
    store.commit('s', [{ ...block, text: '开头' }]);
    store.commit('s', Array(9999).fill({ ...block, text: 'x' }));
    store.commit('s', [{ ...block, text: '结尾' }]);
    const answer = readAnswer(store, 0);
    expect(answer.slice(0, 2)).toBe('开头');
    expect(answer).toBe(text);
  } finally {
    store.close();
  }
});

it('单会话工具更新超过 16 MiB 后，SQLite 重开仍能从完整的正文基线继续', () => {
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-retention-'));
  const tool: CoalescedRecord = {
    ...block,
    blockId: 'tool',
    kind: 'tool_call',
    toolCallId: 'call',
    text: 'x'.repeat(63 * 1024),
  };
  let store = new TimelineStore({ persistDir });
  try {
    store.commit('s', [{ ...block, text: '首段' }]);
    store.commit('s', Array(261).fill(tool));
    store.commit('s', [{ ...block, text: '尾段' }]);
    store.close();
    store = new TimelineStore({ persistDir });
    store.registerRebuilder('s', () => {
      store.commit('s', [
        { ...block, epoch: 2, text: '首段尾段' },
        { ...tool, epoch: 2 },
      ]);
    });
    expect(readAnswer(store)).toBe('首段尾段');
    store.commit('s', [{ ...block, epoch: store.headOf('s').epoch, text: '续写' }]);
    expect(readAnswer(store)).toBe('首段尾段续写');
  } finally {
    store.close();
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
});
