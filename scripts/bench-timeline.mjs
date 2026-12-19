// 从仓库根目录执行 node --import tsx scripts/bench-timeline.mjs。使用内存存储隔离磁盘波动。
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { TimelineCoalescer } from '../packages/desktop/src/daemon/timeline/coalescer.ts';
import { TimelineStore } from '../packages/desktop/src/daemon/timeline/store.ts';

const row = {
  sessionId: 'a',
  epoch: 1,
  turnId: 't',
  kind: 'assistant_delta',
  messageId: 'm',
  blockId: 'b',
  createdAt: 1,
};

/** 首轮预热，随后报告五次实际耗时及中位数。定时器与机器负载会影响数据，禁止作为绝对耗时门禁。 */
async function measure(name, run) {
  await run();
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    await run();
    samples.push(Number((performance.now() - start).toFixed(3)));
  }
  console.log({ name, samples, medianMs: [...samples].sort((a, b) => a - b)[2] });
}

for (const [count, width] of [
  [256, 32],
  [4096, 64],
  [8192, 32],
]) {
  const input = { ...row, text: 'x'.repeat(width) };
  await measure(`burst ${count} x ${width} B`, async () => {
    let total = 0;
    const stream = new TimelineCoalescer(
      (rows) => {
        for (const item of rows) total += Buffer.byteLength(item.text);
      },
      { now: () => 1 },
    );
    for (let i = 0; i < count; i++) stream.push(input);
    await stream.close();
    assert.equal(total, count * width);
  });
}

for (const count of [10, 10000]) {
  const store = new TimelineStore();
  for (let i = 0; i < count; i++) store.headOf(`s${i}`);
  await measure(`1000 commits with ${count} idle sessions`, () => {
    const before = store.headOf('a').headSeq;
    for (let i = 0; i < 1000; i++) store.commit('a', [row]);
    assert.equal(store.headOf('a').headSeq, before + 1000);
  });
  store.close();
}
