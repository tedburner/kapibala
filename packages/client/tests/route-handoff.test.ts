import { expect, it, vi } from 'vitest';
import { verifyHandoff } from '../src/route-handoff.js';

const attached = { workspaceId: 'w', conversationId: 'c', sessionEpoch: 2 };
const cursor = {
  sessionId: 'c',
  epoch: 1,
  projectionId: 'p',
  subscriptionId: '00000000-0000-0000-0000-000000000000',
  headSeq: 5,
};
const page = {
  mode: 'delta',
  epoch: 1,
  projectionId: 'p',
  headSeq: 5,
  prevSeq: 5,
  throughSeq: 5,
  items: [],
  hasMore: false,
};
it.each([{ headSeq: 4 }, { epoch: 2 }, { projectionId: 'revoked' }, { sessionId: 'other' }, {}])(
  '只允许同投影已追平的候选，释放临时订阅 %o',
  async (change) => {
    const active = {
      request: vi.fn(async (method: string) => (method === 'timeline.subscribe' ? cursor : page)),
    };
    const next = {
      request: vi.fn(async (method: string) =>
        method === 'session.attach'
          ? { ...attached, subscriptionId: 'temp' }
          : method === 'timeline.subscribe'
            ? { ...cursor, subscriptionId: 'ffffffff-ffff-ffff-ffff-ffffffffffff', ...change }
            : page,
      ),
    };
    expect(await verifyHandoff(active, next, attached)).toBe(!Object.keys(change).length);
    expect(active.request).toHaveBeenCalledWith('timeline.unsubscribe', {
      subscriptionId: '00000000-0000-0000-0000-000000000000',
    });
    expect(next.request).toHaveBeenCalledWith('session.detach', { subscriptionId: 'temp' });
  },
);
it('移动端复用原订阅，候选探测时旧端已前进则保留原连接', async () => {
  const active = { request: vi.fn(async () => ({ ...page, headSeq: 6, throughSeq: 6 })) };
  const next = {
    request: async (method: string) =>
      method === 'session.attach'
        ? { ...attached, subscriptionId: 'temp' }
        : method === 'timeline.subscribe'
          ? { ...cursor, subscriptionId: 'ffffffff-ffff-ffff-ffff-ffffffffffff' }
          : page,
  };
  expect(await verifyHandoff(active, next, attached, cursor)).toBe(false);
  expect(active.request).toHaveBeenCalledTimes(1);
  expect(active.request).toHaveBeenCalledWith(
    'timeline.fetch',
    expect.objectContaining({ subscriptionId: '00000000-0000-0000-0000-000000000000' }),
  );
});
