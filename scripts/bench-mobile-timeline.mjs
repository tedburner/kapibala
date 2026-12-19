// 固定 10,000 条不同消息，模拟断线后的完整基线重建。
import assert from 'node:assert/strict';
import { applyTimelineDeltaToMessages } from '../apps/mobile/src/timeline-merge.ts';
const items = Array.from({ length: 10000 }, (_, n) => ({
  messageId: String(n),
  blockId: 'b',
  kind: 'assistant_delta',
  text: String(n),
}));
const times = [];
for (let i = 0; i < 6; i++) {
  const start = performance.now();
  const messages = applyTimelineDeltaToMessages([], items);
  const ms = performance.now() - start;
  if (i) times.push(ms);
  assert.deepEqual(
    messages.map((m) => m.blocks[0].text),
    items.map((i) => i.text),
  );
}
console.log({ medianMs: times.sort((a, b) => a - b)[2], times });
