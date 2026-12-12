import { describe, expect, it, vi } from 'vitest';
import { prependHistory, restoreHistory, summaryRefresh } from '../src/session-refresh.js';
import type { SnapshotView } from '../src/types.js';

function messages(...ids: string[]) {
  return ids.map((id) => ({ id, role: 'assistant', blocks: [] }));
}

describe('手机连接级摘要与历史', () => {
  it('同页合并通知，在途只补一次，退出页面取消排队任务', async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const read = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      const queue = summaryRefresh(read);
      queue.schedule();
      queue.schedule();
      await vi.advanceTimersByTimeAsync(250);
      expect(read).toHaveBeenCalledTimes(1);
      queue.schedule();
      queue.schedule();
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledTimes(1);
      finish();
      await vi.advanceTimersByTimeAsync(250);
      expect(read).toHaveBeenCalledTimes(2);
      queue.schedule();
      queue.dispose();
      finish();
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it('翻页去重，流式刷新保留已读消息和原游标，跨分支或失去锚点时丢弃旧页', () => {
    const previous: SnapshotView = {
      subscriptionId: 'a',
      conversationId: 'c',
      sessionEpoch: 1,
      historyCursor: 'older',
      truncated: true,
      expanded: true,
      approvals: [],
      messages: prependHistory(messages('1', '2', '2'), messages('2', '3')),
    };
    expect(previous.messages).toEqual(messages('1', '2', '3'));
    const next = {
      ...previous,
      subscriptionId: 'b',
      messages: messages('3', '4'),
      historyCursor: 'head',
      expanded: false,
    };
    expect(restoreHistory(previous, next)).toMatchObject({
      messages: messages('1', '2', '3', '4'),
      historyCursor: 'older',
      subscriptionId: 'b',
    });
    expect(restoreHistory(previous, { ...next, sessionEpoch: 2 }).messages).toEqual(next.messages);
    expect(restoreHistory(previous, { ...next, messages: messages('5') }).messages).toEqual(
      messages('5'),
    );
  });
});
