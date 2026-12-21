import { expect, it, vi } from 'vitest';
import { type DaemonConnection, OwnedSubscriptions, type TimelineViewState } from '../src/index.js';

const subscriptionId = '11111111-1111-4111-8111-111111111111';
const session = { sessionId: 's', epoch: 1 };

function item(seq: number) {
  return {
    ...session,
    seq,
    itemIndex: 0,
    turnId: 'turn',
    kind: 'assistant_delta',
    text: String(seq),
    createdAt: seq,
  };
}

it('观察者保留的旧视图在后续增量到达及窗口裁剪后仍与原水位一致', async () => {
  const subs = new OwnedSubscriptions();
  const conn: DaemonConnection = {
    route: { kind: 'local', url: 'ws://127.0.0.1:1/local' },
    async request<T>(method: string) {
      const cursor = { epoch: 1, projectionId: 'local', headSeq: 1 };
      if (method === 'timeline.subscribe')
        return { ...cursor, sessionId: 's', subscriptionId } as T;
      if (method === 'timeline.fetch') {
        return {
          ...cursor,
          mode: 'reset',
          reason: 'initial',
          items: [item(1)],
          hasMore: false,
        } as T;
      }
      throw new Error(method);
    },
    onEvent: () => () => {},
    onClose: () => () => {},
    close: () => {},
  };
  let first: TimelineViewState | undefined;
  subs.subscribe('s', {
    onStateChange(state) {
      if (state.status === 'live') first ??= state;
    },
  });
  const generation = subs.attachConnection(conn);
  await vi.waitFor(() => expect(first?.lastSeq).toBe(1));
  const append = (prevSeq: number, count: number) => {
    subs.handleEvent(generation, 'timeline.delta', subscriptionId, {
      ...session,
      prevSeq,
      seq: prevSeq + count,
      items: Array.from({ length: count }, (_, i) => item(prevSeq + i + 1)),
    });
  };
  append(1, 1);
  expect(subs.getState('s')?.lastSeq).toBe(2);
  expect(first?.items.map((row) => row.seq)).toEqual([1]);
  const second = subs.getState('s')!;
  for (let i = 2; i < 10_002; i += 40) append(i, 40);
  expect(subs.getState('s')?.lastSeq).toBe(10_002);
  expect(first?.items[0]?.text).toBe('1');
  expect(second.items.map((row) => row.text)).toEqual(['1', '2']);
});
