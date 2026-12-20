// 使用真实远程投影和分页逻辑，单独测量已有槽位快照的组装，不包含读取磁盘和网络。
import assert from 'node:assert/strict';
import { RemoteHistory } from '../packages/desktop/src/agent-host/remote/history.ts';
import { buildSnapshot } from '../packages/desktop/src/agent-host/remote/snapshot.ts';

function measure(count) {
  const messages = Array.from({ length: count }, (_, i) => ({
    id: String(i),
    role: i % 2 ? 'assistant' : 'user',
    state: 'completed',
    persisted: true,
    blocks: [{ id: 'body', kind: 'text', state: 'completed', revision: 1, text: `正文 ${i}` }],
  }));
  const state = { messages, pendingMessages: [], order: messages.map((m) => m.id) };
  const slot = { handle: { snapshot: () => state } };
  let calls = 0;
  const input = {
    kernel: { findSlot: () => slot },
    history: new RemoteHistory({}),
    generation: { hostInstanceId: 'h', controlEpoch: 1 },
    subscription: {
      id: 's',
      deviceKey: 'd',
      workspaceId: 'w',
      workspaceName: 'w',
      conversationId: 'chat',
      title: 't',
      sessionEpoch: 1,
      seq: 0,
      slotId: 'slot',
      history: { conversationId: 'chat', epoch: '1', messages: [] },
    },
    approvals: () => [],
    redact: (s) => {
      calls++;
      return s;
    },
  };
  const durations = [];
  for (let i = 0; i < 8; i++) {
    calls = 0;
    const start = performance.now();
    const result = buildSnapshot(input);
    if (i > 0) durations.push(performance.now() - start);
    assert.deepEqual(result.messages, messages.slice(-40));
    assert.deepEqual(result.order, state.order.slice(-40));
    assert.equal(result.truncated, count > 40);
    assert.equal(Boolean(result.historyCursor), count > 40);
  }
  durations.sort((a, b) => a - b);
  return { count, calls, medianMs: Number(durations[3].toFixed(4)) };
}
console.table([40, 10000].map(measure));
