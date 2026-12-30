import type { RemoteBotSummary } from '@kiturone/kapibala-protocol/remote';
import { expect, it } from 'vitest';
import { BotsStore } from '../src/bots.js';

const sample = (overrides: Partial<RemoteBotSummary> = {}): RemoteBotSummary => ({
  botId: 'bot-1',
  name: 'CI 守卫',
  status: 'active',
  activeRuns: 1,
  pendingInboxCount: 2,
  pendingProposalCount: 1,
  recentTitles: ['检查失败'],
  ...overrides,
});

it('BotsStore 按单调水位合并增量、丢弃重复、跳跃时触发重拉并支持撤权清空', () => {
  const store = new BotsStore();
  expect(store.applySnapshot([sample()], 10)).toBe(true);
  expect(store.pendingTotal()).toBe(3);

  // 重复或旧水位事件直接丢弃
  expect(store.applyChange({ revision: 10, kind: 'remove', botId: 'bot-1' })).toEqual({
    applied: false,
    resyncRequired: false,
    watermark: 10,
  });
  expect(store.list()).toHaveLength(1);

  // 连续水位正常合入
  expect(
    store.applyChange({
      revision: 11,
      kind: 'upsert',
      bot: sample({
        botId: 'bot-2',
        name: '文档助手',
        pendingInboxCount: 1,
        pendingProposalCount: 0,
      }),
    }),
  ).toEqual({ applied: true, resyncRequired: false, watermark: 11 });
  expect(store.list()).toHaveLength(2);
  expect(store.pendingTotal()).toBe(4);

  // 水位跳跃要求重拉快照，不破坏已有状态
  expect(store.applyChange({ revision: 15, kind: 'remove', botId: 'bot-1' })).toEqual({
    applied: false,
    resyncRequired: true,
    watermark: 11,
  });
  expect(store.list()).toHaveLength(2);

  // 重连强刷重置基线
  expect(store.applySnapshot([sample({ botId: 'bot-2' })], 1, { force: true })).toBe(true);
  expect(store.currentWatermark).toBe(1);
  expect(store.list().map((b) => b.botId)).toEqual(['bot-2']);

  // 撤权立即清空
  store.clear();
  expect(store.list()).toHaveLength(0);
  expect(store.currentWatermark).toBe(0);
});
