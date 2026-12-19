import { describe, expect, it } from 'vitest';
import { applyTimelineDeltaToMessages } from '../src/timeline-merge';

describe('移动端增量 Timeline 消息合并', () => {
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
