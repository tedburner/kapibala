import { describe, expect, it, vi } from 'vitest';
import {
  checkPendingOperation,
  currentSnapshot,
  prependHistory,
  restoreHistory,
  summaryRefresh,
} from '../src/session-refresh.js';
import { type SnapshotView, toMessages } from '../src/types.js';

function messages(...ids: string[]) {
  return ids.map((id) => ({ id, role: 'assistant', blocks: [] }));
}

describe('手机连接级摘要与历史', () => {
  it('未落盘片段按宿主顺序插入，缺少顺序的旧快照仍保留所有消息', () => {
    const saved = messages('first', 'last');
    const pending = messages('middle');
    expect(toMessages(saved, pending, ['first', 'middle', 'last'])).toEqual(
      messages('first', 'middle', 'last'),
    );
    expect(toMessages(saved, pending)).toEqual(messages('first', 'last', 'middle'));
    expect(saved).toEqual(messages('first', 'last'));
  });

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
    const streamed = { ...previous, messages: messages('1', '2', '3', '4') };
    expect(currentSnapshot(previous, streamed)).toBe(streamed);
    expect(currentSnapshot(previous, { ...streamed, subscriptionId: 'new' })).toBeUndefined();
    expect(currentSnapshot(previous, { ...streamed, sessionEpoch: 2 })).toBeUndefined();
    expect(currentSnapshot(previous, undefined)).toBeUndefined();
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

describe('断线后核对发送结果', () => {
  it.each(['accepted', 'unknown'])('收到 %s 后停止查询旧标识', async (status) => {
    const pending = new Map([['session', 'first']]);
    expect(
      await checkPendingOperation(
        pending,
        'session',
        'first',
        () => true,
        async () => ({ status }),
      ),
    ).toBe(status);
    expect(pending.size).toBe(0);
  });
  it('瞬时错误保留标识，撤销发送权限后不再反复查询', async () => {
    const pending = new Map([['session', 'first']]);
    const query = (code: string) =>
      checkPendingOperation(
        pending,
        'session',
        'first',
        () => true,
        async () => {
          throw new Error(code);
        },
      );
    await expect(query('HOST_UNAVAILABLE')).rejects.toThrow('HOST_UNAVAILABLE');
    expect(pending.get('session')).toBe('first');
    await expect(query('FORBIDDEN')).rejects.toThrow('FORBIDDEN');
    expect(pending.size).toBe(0);
  });
  it('旧订阅和旧操作的迟到响应都不能撤下当前操作', async () => {
    const pending = new Map([['session', 'second']]);
    const query = async () => ({ status: 'accepted' });
    expect(
      await checkPendingOperation(pending, 'session', 'second', () => false, query),
    ).toBeUndefined();
    expect(
      await checkPendingOperation(pending, 'session', 'first', () => true, query),
    ).toBeUndefined();
    expect(pending.get('session')).toBe('second');
  });
});

it('工具行使用主机提供的名称与动作，不接收命令或路径摘要', () => {
  const tool = {
    name: 'read_file',
    displayName: '读文件',
    verb: '读取',
    chip: 'private',
    input: 'private',
  };
  const [message] = toMessages([
    { id: 'm', role: 'assistant', blocks: [{ id: 'b', kind: 'tool', tool }] },
  ]);
  expect(message?.blocks).toEqual([
    { id: 'b', kind: 'tool', text: '', toolName: '读文件', toolVerb: '读取' },
  ]);
});
