import { describe, expect, it } from 'vitest';
import { applyTimelineDeltaToMessages, timelineAction } from '../src/timeline-merge';

it('恢复缓存按 UTF-8 字节和帧数双重限流，溢出立即释放正文', async () => {
  const { createRecoveryBuffer } = await import('../src/timeline-merge');
  const buffer = createRecoveryBuffer('s');
  const item = {
    sessionId: 's',
    epoch: 1,
    seq: 1,
    itemIndex: 0,
    turnId: 't',
    kind: 'assistant_delta' as const,
    createdAt: 1,
    text: '中'.repeat(120000),
  };
  const frame = { sessionId: 's', epoch: 1, prevSeq: 0, seq: 1, items: [item] };
  buffer.push(frame);
  buffer.push(frame);
  expect(buffer.overflow).toBe(false);
  buffer.push(frame);
  expect(buffer.overflow).toBe(true);
  expect(buffer.frames).toHaveLength(0);
  const small = createRecoveryBuffer('s');
  for (let n = 0; n < 129; n++) small.push({ ...frame, items: [] });
  expect(small.overflow).toBe(true);
  expect(small.frames).toHaveLength(0);
});
it('附带快照水位时一万条历史只需一次 resume，落后时按水位取尾段', async () => {
  const { catchUpTimeline } = await import('../src/timeline-merge');
  const cursor = {
    subscriptionId: 'sub',
    sessionId: 's',
    projectionId: 'p',
    epoch: 1,
    headSeq: 10000,
  };
  for (const behind of [false, true]) {
    const calls: string[] = [];
    const result = await catchUpTimeline(
      cursor,
      [],
      async (method, params) => {
        calls.push(method);
        if (method === 'timeline.fetch') {
          expect(params).toMatchObject({ afterSeq: 10000 });
          return {
            mode: 'delta',
            prevSeq: 10000,
            throughSeq: 10001,
            epoch: 1,
            headSeq: 10001,
            projectionId: 'p',
            items: [],
            hasMore: false,
          };
        }
        return behind && calls.length === 1
          ? { status: 'behind', latestSeq: 10001 }
          : { status: 'live', headSeq: behind ? 10001 : 10000 };
      },
      'snapshot',
    );
    expect(result.cursor.headSeq).toBe(behind ? 10001 : 10000);
    expect(calls).toEqual(
      behind ? ['timeline.resume', 'timeline.fetch', 'timeline.resume'] : ['timeline.resume'],
    );
  }
});
it('按固定水位追平旧快照与订阅之间的增量，不重复已有前缀', async () => {
  const { catchUpTimeline } = await import('../src/timeline-merge');
  const cursor = { subscriptionId: 'sub', sessionId: 's', projectionId: 'p', epoch: 1, headSeq: 2 };
  const messages = [
    { id: 'm', role: 'assistant', blocks: [{ id: 'b', kind: 'text', text: '开头' }] },
  ];
  const item = {
    sessionId: 's',
    epoch: 1,
    itemIndex: 0,
    turnId: 't',
    kind: 'assistant_delta',
    messageId: 'm',
    blockId: 'b',
    createdAt: 1,
  };
  let pages = 0;
  const result = await catchUpTimeline(cursor, messages, async (method) => {
    if (method === 'timeline.resume') return { status: 'live', headSeq: 2 };
    const first = pages++ === 0;
    return {
      mode: 'reset',
      reason: 'initial',
      epoch: 1,
      projectionId: 'p',
      headSeq: 2,
      items: [{ ...item, seq: first ? 1 : 2, text: first ? '开头' : '结尾' }],
      hasMore: first,
      ...(first ? { nextPageToken: 'next' } : {}),
    };
  });
  expect(result.messages[0]?.blocks[0]?.text).toBe('开头结尾');
  expect(pages).toBe(2);
});
it('追赶期间新增尾帧按已覆盖水位继续读取，页内重复或超过覆盖水位的内容一律拒绝', async () => {
  const { catchUpTimeline } = await import('../src/timeline-merge');
  const cursor = { subscriptionId: 'sub', sessionId: 's', projectionId: 'p', epoch: 1, headSeq: 2 };
  const item = {
    sessionId: 's',
    epoch: 1,
    itemIndex: 0,
    turnId: 't',
    kind: 'assistant_delta',
    messageId: 'm',
    blockId: 'b',
    createdAt: 1,
  };
  const delta = {
    epoch: 1,
    projectionId: 'p',
    mode: 'delta',
    prevSeq: 2,
    headSeq: 3,
    throughSeq: 3,
    hasMore: false,
    items: [{ ...item, seq: 3, text: '前' }],
  };
  const replies = [
    delta,
    { status: 'behind', latestSeq: 4 },
    { ...delta, prevSeq: 3, headSeq: 4, throughSeq: 4, items: [{ ...item, seq: 4, text: '后' }] },
    { status: 'live', headSeq: 4 },
  ];
  const result = await catchUpTimeline(cursor, [], async () => replies.shift(), false);
  expect(result.messages[0]?.blocks[0]?.text).toBe('前后');
  expect(result.cursor.headSeq).toBe(4);
  for (const invalid of [
    { ...delta, items: [...delta.items, ...delta.items] },
    { ...delta, headSeq: 4, items: [{ ...item, seq: 4 }] },
  ]) {
    await expect(
      catchUpTimeline(
        cursor,
        [],
        async (method) => (method === 'timeline.resume' ? { status: 'live', headSeq: 3 } : invalid),
        false,
      ),
    ).rejects.toThrow('HISTORY_STALE');
  }
});
describe('移动端增量 Timeline 消息合并', () => {
  it('空投影也推进水位，重放丢弃，缺口、跨代及错误条目要求重新附着', () => {
    const cursor = {
      sessionId: 's',
      subscriptionId: 'sub',
      headSeq: 3,
      epoch: 1,
      projectionId: 'p',
    };
    const delta = { sessionId: 's', epoch: 1, prevSeq: 3, seq: 5, items: [] };
    expect(timelineAction(cursor, delta)).toBe('apply');
    expect(timelineAction({ ...cursor, headSeq: 5 }, delta)).toBe('ignore');
    expect(timelineAction(cursor, { ...delta, prevSeq: 4 })).toBe('reset');
    expect(timelineAction(cursor, { ...delta, epoch: 2 })).toBe('reset');
    expect(timelineAction(cursor, { ...delta, sessionId: 'other' })).toBe('reset');
    const item = {
      sessionId: 's',
      epoch: 1,
      seq: 3,
      itemIndex: 0,
      turnId: 't',
      kind: 'assistant_delta' as const,
      createdAt: 0,
    };
    expect(timelineAction(cursor, { ...delta, items: [item] })).toBe('reset');
  });

  it('将连续 assistant_delta 与 thinking_delta 增量追加到同一消息块，并支持 tool_call 覆盖更新', () => {
    const step1 = applyTimelineDeltaToMessages(
      [],
      [
        {
          sessionId: 's1',
          epoch: 1,
          seq: 1,
          itemIndex: 0,
          turnId: 't1',
          kind: 'assistant_delta',
          messageId: 'm1',
          blockId: 'b1',
          text: 'Hello',
          createdAt: 1,
        },
        {
          sessionId: 's1',
          epoch: 1,
          seq: 2,
          itemIndex: 0,
          turnId: 't1',
          kind: 'assistant_delta',
          messageId: 'm1',
          blockId: 'b1',
          text: ' World',
          createdAt: 2,
        },
        {
          sessionId: 's1',
          epoch: 1,
          seq: 3,
          itemIndex: 0,
          turnId: 't1',
          kind: 'tool_call',
          messageId: 'm1',
          blockId: 'b2',
          toolCallId: 'call-1',
          text: 'running',
          createdAt: 3,
        },
      ],
    );
    expect(step1).toHaveLength(1);
    expect(step1[0]?.blocks).toEqual([
      { id: 'b1', kind: 'text', text: 'Hello World' },
      { id: 'b2', kind: 'tool', text: 'running', toolName: 'call-1' },
    ]);

    const step2 = applyTimelineDeltaToMessages(step1, [
      {
        sessionId: 's1',
        epoch: 1,
        seq: 4,
        itemIndex: 0,
        turnId: 't1',
        kind: 'tool_call',
        messageId: 'm1',
        blockId: 'b2',
        toolCallId: 'call-1',
        text: 'done',
        terminal: true,
        createdAt: 4,
      },
    ]);
    expect(step2[0]?.blocks[1]?.text).toBe('done');
  });
});
