// 仅统计固定首屏已收到后，追赶至 live 的 fetch/resume 往返。无真实网络、UI 或休眠。
import assert from 'node:assert/strict';
import {
  applyTimelineDeltaToMessages,
  catchUpTimeline,
} from '../apps/mobile/src/timeline-merge.ts';
import { TimelineSubscriptionHub } from '../packages/desktop/src/daemon/timeline/hub.ts';
import { TimelineStore } from '../packages/desktop/src/daemon/timeline/store.ts';

const base = {
  sessionId: 'chat',
  epoch: 1,
  kind: 'assistant_delta',
  blockId: 'body',
  createdAt: 1,
};
const peer = {
  peerId: 'mobile',
  bufferedBytes: () => 0,
  canAccept: () => true,
  onDrain: () => () => {},
  emit: () => assert.fail('只读期间不得发送实时帧'),
};

/** 两条路径使用相同的可见首屏。模拟传输 JSON 往返并断言正文、水位和请求次数。 */
async function recover(count, append, combined) {
  const store = new TimelineStore();
  const hub = new TimelineSubscriptionHub(store);
  try {
    const records = Array.from({ length: count }, (_, i) => ({
      ...base,
      messageId: String(i),
      turnId: String(i),
      text: `正文${i}`,
    }));
    const committed = store.commit(base.sessionId, records);
    const snapshot = applyTimelineDeltaToMessages([], committed.items.slice(-40));
    const cursor = hub.subscribe({
      sessionId: base.sessionId,
      projectionId: 'remote:1:chat',
      subject: 'device',
      mode: 'readonly',
      peer,
    });
    let final = committed;
    if (append) {
      final = store.commit(base.sessionId, [{ ...records.at(-1), text: '尾段' }]);
      hub.publishCommit({ sessionId: base.sessionId, ...final });
    }
    let bytes = 0;
    let requests = 0;
    function wire(payload) {
      const raw = JSON.stringify(payload);
      bytes += Buffer.byteLength(raw);
      return JSON.parse(raw);
    }
    const request = async (method, params) => {
      requests++;
      const args = wire(params);
      assert.equal(args.subscriptionId, cursor.subscriptionId);
      if (method === 'timeline.resume') return wire(hub.resume(args));
      assert.equal(method, 'timeline.fetch');
      return wire(store.fetch({ ...args, subject: cursor.subscriptionId }));
    };
    const result = await catchUpTimeline(cursor, snapshot, request, combined ? 'snapshot' : true);
    const expected = append ? applyTimelineDeltaToMessages(snapshot, final.items) : snapshot;
    assert.deepEqual(result.messages, expected);
    assert.equal(result.cursor.headSeq, final.seq);
    assert.equal(
      requests,
      combined ? (append ? 3 : 1) : Math.ceil(Math.min(final.seq, 10000) / 40) + 1,
    );
    return { messages: count, append, combined, requests, bytes };
  } finally {
    hub.close();
    store.close();
  }
}
const results = [];
for (const count of [40, 10000])
  for (const append of [false, true])
    for (const combined of [false, true]) results.push(await recover(count, append, combined));
console.table(results);
