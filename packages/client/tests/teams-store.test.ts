import { describe, expect, it } from 'vitest';
import { TeamsStore } from '../src/teams.js';

const teamA = {
  teamId: 'team_11111111-1111-4111-8111-111111111111',
  name: 'Backend Team',
  status: 'active' as const,
  memberCount: 3,
  visibleThreadCount: 2,
  pendingProposalCount: 1,
  defaultFormation: 'parallel' as const,
  defaultChatDispatchMode: 'lead_only' as const,
};

describe('TeamsStore 增量合并与断档补偿', () => {
  it('按 stateRevision 去重、检测 eventSeq 断档并在撤权时清空缓存', () => {
    const store = new TeamsStore();
    store.applySnapshot([teamA], 10);
    expect(store.list()).toHaveLength(1);

    // 过期 stateRevision 被忽略，新修订生效
    expect(store.applySummary({ ...teamA, memberCount: 4 }, 2)).toBe(true);
    expect(store.applySummary({ ...teamA, memberCount: 99 }, 1)).toBe(false);
    expect(store.get(teamA.teamId)?.memberCount).toBe(4);

    // 序号连续不触发 resync，跳跃触发 resync，旧序号忽略
    expect(store.observeEventSeq(11)).toEqual({ ignored: false, resyncRequired: false });
    expect(store.observeEventSeq(10)).toEqual({ ignored: true, resyncRequired: false });
    expect(store.observeEventSeq(15)).toEqual({ ignored: false, resyncRequired: true });

    // 撤权清空
    store.clear();
    expect(store.list()).toEqual([]);
  });

  it('拒绝乱序旧快照并在 resyncPending 期间阻止过期摘要污染', () => {
    const store = new TeamsStore();
    store.applySnapshot([teamA], 20);
    // 旧快照 (15 < 20) 被拒绝
    expect(store.applySnapshot([], 15)).toBe(false);
    expect(store.list()).toHaveLength(1);

    // 发生序号断档 (25) -> 进入 resyncPending，不足以覆盖断档目标的快照 (22 < 25) 也被拒绝
    expect(store.observeEventSeq(25)).toEqual({ ignored: false, resyncRequired: true });
    expect(store.applySnapshot([{ ...teamA, memberCount: 88 }], 22)).toBe(false);
    expect(store.applySummary({ ...teamA, memberCount: 99 }, 5)).toBe(false);
    expect(store.get(teamA.teamId)?.memberCount).toBe(3);

    // 覆盖断档目标的新快照 (25) 到达后清除 resyncPending 并恢复正常增量合并
    expect(store.applySnapshot([{ ...teamA, memberCount: 5 }], 25)).toBe(true);
    expect(store.get(teamA.teamId)?.memberCount).toBe(5);
  });
});
