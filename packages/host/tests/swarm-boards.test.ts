import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { BoardScheduler, BoardsStore } from '../src/host/boards/index.js';
import { SwarmService } from '../src/host/swarm/service.js';

it('蜂群只认领一张根卡，拒绝旧预览，独立验收成功才释放 WIP', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'kpbl-swarm-board-'));
  const projectKey = 'board';
  const store = new BoardsStore({ homeDirectory, projectKey });
  const boards = new BoardScheduler({ store });
  const service = new SwarmService({
    homeDirectory,
    projectKey,
    sessionId: 'session',
    branchId: 'main',
    boards,
    runner: async (_, claim) => ({
      kind: claim.role === 'worker' ? 'submit' : 'approve',
      text: '依据',
    }),
  });
  try {
    const created = boards.createBoard({
      name: 'test',
      workspaceRoot: homeDirectory,
      projectKey,
      parallel: 1,
    });
    if (!created.ok) throw new Error(created.message);
    const boardId = created.value.board.id;
    const card = boards.createCard({
      boardId,
      title: '检查权限边界',
      body: '只读',
      readiness: 'ready',
    });
    if (!card.ok) throw new Error(card.message);
    expect(service.planCard).toBeTypeOf('function');
    const plan = service.planCard(card.value.id);
    expect(boards.getBoard(boardId)?.counts.availableWipSlots).toBe(1);
    boards.updateCard(card.value.id, { title: '已修改' });
    expect(() => service.start(plan.id)).toThrow('STALE_CARD');
    expect(() => service.planCard(card.value.id, 'review', null)).toThrow('STALE_PLAN');
    const updated = service.planCard(card.value.id, 'review', plan.id);
    expect(updated.state.plan.template).toBe('review');
    const done = new Promise<void>((resolve) =>
      service.subscribe((run) => {
        if (run.state.status === 'ready_for_review') resolve();
      }),
    );
    const reserve = boards.syncSwarm.bind(boards);
    vi.spyOn(boards, 'syncSwarm').mockImplementationOnce((update) => {
      reserve(update);
      throw new Error('LOST_RESERVATION_RECEIPT');
    });
    expect(() => service.start(updated.id)).toThrow('LOST_RESERVATION_RECEIPT');
    expect(service.snapshot()?.startedAt).toBeUndefined();
    expect(boards.getBoard(boardId)?.counts.availableWipSlots).toBe(0);
    service.start(updated.id);
    expect(
      store
        .load()
        .cards.find((v) => v.id === card.value.id)
        ?.history.filter((h) => h.event === 'started'),
    ).toHaveLength(1);
    expect(boards.getBoard(boardId)?.counts.availableWipSlots).toBe(0);
    expect(boards.submitCardForReview(card.value.id, '伪造通过', 'session').ok).toBe(false);
    await done;
    const view = boards.getBoard(boardId)!;
    expect(() => service.planCard(card.value.id)).toThrow('已就绪');
    expect(view.cards).toHaveLength(1);
    expect(view.cards[0]).toMatchObject({ column: 'review', lastReply: '依据' });
    expect(view.counts.availableWipSlots).toBe(1);
    expect(boards.acceptCard(card.value.id).ok).toBe(true);
    expect(store.load().version).toBe(2);
    const second = boards.createCard({ boardId, title: '取消测试', body: '', readiness: 'ready' });
    if (!second.ok) throw new Error(second.message);
    const retry = service.planCard(second.value.id);
    service.start(retry.id);
    vi.spyOn(boards, 'syncSwarm').mockImplementationOnce(() => {
      throw new Error('BOARD_UNAVAILABLE');
    });
    service.control(retry.id, 'stop');
    expect(service.snapshot()?.syncPending).toBe(true);
    service.syncCard(retry.id);
    expect(service.snapshot()?.syncPending).toBeUndefined();
    service.syncCard(retry.id);
    const cancelled = store.load().cards.find((item) => item.id === second.value.id)!;
    expect(cancelled).toMatchObject({ column: 'todo', readiness: 'draft' });
    expect(cancelled.history.filter((item) => item.event === 'moved')).toHaveLength(1);
    expect(service.snapshot()?.state.status).toBe('cancelled');
    // 预留成功但启动回执丢失后，用户直接取消预览也必须幂等释放根卡
    const third = boards.createCard({ boardId, title: '预留后取消', body: '', readiness: 'ready' });
    if (!third.ok) throw new Error(third.message);
    const pending = service.planCard(third.value.id);
    vi.spyOn(boards, 'syncSwarm').mockImplementationOnce((update) => {
      reserve(update);
      throw new Error('LOST_BEFORE_COMMIT');
    });
    expect(() => service.start(pending.id)).toThrow('LOST_BEFORE_COMMIT');
    expect(boards.getBoard(boardId)?.counts.availableWipSlots).toBe(0);
    service.control(pending.id, 'stop');
    expect(boards.getBoard(boardId)?.counts.availableWipSlots).toBe(1);
    expect(store.load().cards.find((item) => item.id === third.value.id)?.column).toBe('todo');
  } finally {
    service.close();
    rmSync(homeDirectory, { recursive: true, force: true });
  }
});

it('删除未启动预览关联的根卡后取消预览不阻塞后续建群', () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'kpbl-swarm-del-card-'));
  const projectKey = 'board';
  const store = new BoardsStore({ homeDirectory, projectKey });
  const boards = new BoardScheduler({ store });
  const service = new SwarmService({
    homeDirectory,
    projectKey,
    sessionId: 'session',
    branchId: 'main',
    boards,
    runner: async (_, claim) => ({
      kind: claim.role === 'worker' ? 'submit' : 'approve',
      text: '依据',
    }),
  });
  try {
    const created = boards.createBoard({
      name: 'test',
      workspaceRoot: homeDirectory,
      projectKey,
      parallel: 1,
    });
    if (!created.ok) throw new Error(created.message);
    const boardId = created.value.board.id;
    const card = boards.createCard({
      boardId,
      title: '即将删除的卡片',
      body: '预览态',
      readiness: 'ready',
    });
    if (!card.ok) throw new Error(card.message);
    const preview = service.planCard(card.value.id);
    expect(boards.deleteCard(card.value.id)).toBe(true);
    service.control(preview.id, 'stop');
    expect(service.snapshot()?.syncPending).toBeUndefined();
    expect(service.snapshot()?.state.status).toBe('cancelled');
    // 取消后同一分支可立即创建新计划，不再被 SWARM_SYNC_REQUIRED 锁死
    const nextCard = boards.createCard({
      boardId,
      title: '新任务',
      body: '',
      readiness: 'ready',
    });
    if (!nextCard.ok) throw new Error(nextCard.message);
    const nextPlan = service.planCard(nextCard.value.id);
    expect(nextPlan.root?.cardId).toBe(nextCard.value.id);
  } finally {
    service.close();
    rmSync(homeDirectory, { recursive: true, force: true });
  }
});

it('根卡预留成功但丢失回执时阻止修订或替换预览，避免遗留永久占位', () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'kpbl-swarm-reserve-lost-'));
  const projectKey = 'board';
  const store = new BoardsStore({ homeDirectory, projectKey });
  const boards = new BoardScheduler({ store });
  const service = new SwarmService({
    homeDirectory,
    projectKey,
    sessionId: 'session',
    branchId: 'main',
    boards,
    runner: async (_, claim) => ({
      kind: claim.role === 'worker' ? 'submit' : 'approve',
      text: '依据',
    }),
  });
  try {
    const created = boards.createBoard({
      name: 'test',
      workspaceRoot: homeDirectory,
      projectKey,
      parallel: 1,
    });
    if (!created.ok) throw new Error(created.message);
    const boardId = created.value.board.id;
    const card = boards.createCard({
      boardId,
      title: '预留回执丢失测试',
      body: '',
      readiness: 'ready',
    });
    if (!card.ok) throw new Error(card.message);
    const preview = service.planCard(card.value.id);
    const reserve = boards.syncSwarm.bind(boards);
    vi.spyOn(boards, 'syncSwarm').mockImplementationOnce((update) => {
      reserve(update);
      throw new Error('LOST_RECEIPT');
    });
    expect(() => service.start(preview.id)).toThrow('LOST_RECEIPT');
    expect(boards.getBoard(boardId)?.counts.availableWipSlots).toBe(0);
    // 修订分工、改预算、替换预览均必须被拦住，防止旧运行占位变成孤儿
    expect(() => service.revise(preview.id, 'worker-1', '新分工')).toThrow('SWARM_SYNC_REQUIRED');
    expect(() => service.budget(preview.id, 1000)).toThrow('SWARM_SYNC_REQUIRED');
    // 通过 syncCard 明确释放占位后恢复可用 WIP，再重新标为 ready 后可建新计划
    service.syncCard(preview.id);
    expect(boards.getBoard(boardId)?.counts.availableWipSlots).toBe(1);
    expect(store.load().cards.find((c) => c.id === card.value.id)?.column).toBe('todo');
    expect(boards.updateCard(card.value.id, { readiness: 'ready' }).ok).toBe(true);
    const fresh = service.planCard(card.value.id);
    expect(fresh.id).not.toBe(preview.id);
  } finally {
    service.close();
    rmSync(homeDirectory, { recursive: true, force: true });
  }
});

it('蜂群根卡进入待验收后可通过专用返工流程打回并创建保留原运行关联的后继计划', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'kpbl-swarm-rework-card-'));
  const projectKey = 'board';
  const store = new BoardsStore({ homeDirectory, projectKey });
  const boards = new BoardScheduler({ store });
  const service = new SwarmService({
    homeDirectory,
    projectKey,
    sessionId: 'session',
    branchId: 'main',
    boards,
    runner: async (_, claim) => ({
      kind: claim.role === 'worker' ? 'submit' : 'approve',
      text: '依据',
    }),
  });
  try {
    const created = boards.createBoard({
      name: 'test',
      workspaceRoot: homeDirectory,
      projectKey,
      parallel: 1,
    });
    if (!created.ok) throw new Error(created.message);
    const boardId = created.value.board.id;
    const card = boards.createCard({
      boardId,
      title: '审查认证流程',
      body: '覆盖刷新与吊销',
      readiness: 'ready',
    });
    if (!card.ok) throw new Error(card.message);
    const first = service.planCard(card.value.id, 'review');
    const firstDone = new Promise<void>((resolve) =>
      service.subscribe((run) => {
        if (run.id === first.id && run.state.status === 'ready_for_review') resolve();
      }),
    );
    service.start(first.id);
    await firstDone;
    expect(boards.getBoard(boardId)?.cards[0]?.column).toBe('review');
    // 普通单 Agent 打回仍拒绝蜂群卡片，但专用返工流程可打回并生成待确认后继计划
    expect((await boards.rejectReviewCard(card.value.id, '补充测试')).ok).toBe(false);
    const followUp = service.reworkCard(card.value.id, '请补充吊销令牌的边界测试');
    expect(followUp.id).not.toBe(first.id);
    expect(followUp.state.reason).toBe('AWAITING_APPROVAL');
    expect(followUp.state.plan.template).toBe('review');
    expect(followUp.state.plan.goal).toContain(first.id);
    expect(followUp.state.plan.goal).toContain('请补充吊销令牌的边界测试');
    const reopened = store.load().cards.find((c) => c.id === card.value.id)!;
    expect(reopened.column).toBe('todo');
    expect(reopened.readiness).toBe('ready');
    expect(reopened.swarmRunId).toBeUndefined();
    expect(reopened.history.at(-1)).toMatchObject({
      event: 'rejected',
      from: 'review',
      to: 'todo',
      note: '请补充吊销令牌的边界测试',
    });
    const secondDone = new Promise<void>((resolve) =>
      service.subscribe((run) => {
        if (run.id === followUp.id && run.state.status === 'ready_for_review') resolve();
      }),
    );
    service.start(followUp.id);
    await secondDone;
    expect(boards.getBoard(boardId)?.cards[0]).toMatchObject({
      column: 'review',
      swarmRunId: followUp.id,
    });
  } finally {
    service.close();
    rmSync(homeDirectory, { recursive: true, force: true });
  }
});
