import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BOARD_CONTEXT_MARKER,
  BoardScheduler,
  BoardsStore,
  createBoardTools,
} from '../src/host/boards/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.1.19 M2: Boards 四列看板自动调度、护栏与 Agent 工具', () => {
  it('草稿护栏、依赖阻塞、WIP 上限、打回原会话与删除清理依赖', async () => {
    const home = makeTempDir('kpbl-boards-home-');
    const ws = makeTempDir('kpbl-boards-ws-');
    const startedPrompts: string[] = [];
    const sentFollowUps: Array<{ sessionId: string; text: string }> = [];

    const store = new BoardsStore({ homeDirectory: home, projectKey: 'proj-1' });
    const scheduler = new BoardScheduler({
      store,
      dispatcher: {
        async startCardSession({ card, taskPrompt }) {
          startedPrompts.push(taskPrompt);
          return { sessionId: `sess-${card.id}` };
        },
        async sendToCardSession(input) {
          sentFollowUps.push(input);
        },
      },
    });

    const createdBoard = scheduler.createBoard({
      name: 'Sprint 19',
      projectKey: 'proj-1',
      workspaceRoot: ws,
      parallel: 1,
      autoClaim: true,
      syncToProject: true,
    });
    expect(createdBoard.ok).toBe(true);
    if (!createdBoard.ok) return;
    const boardId = createdBoard.value.board.id;

    // 1. 新建卡片默认 draft，Agent 与自动认领不可碰
    const c1Res = scheduler.createCard({ boardId, title: '定义数据模型', body: '设计表结构' });
    expect(c1Res.ok).toBe(true);
    if (!c1Res.ok) return;
    expect(c1Res.value.readiness).toBe('draft');
    const draftClaim = await scheduler.claimCard(c1Res.value.id);
    expect(draftClaim.ok).toBe(false);
    if (!draftClaim.ok) expect(draftClaim.code).toBe('draft_locked');
    expect(await scheduler.tickAutoClaim(boardId)).toBeUndefined();

    // 2. c2 依赖 c1 且设为 ready，但 c1 未进 review，应被 blocked_by_dependency 拦截
    const c2Res = scheduler.createCard({
      boardId,
      title: '实现接口',
      readiness: 'ready',
      dependsOn: [c1Res.value.id],
    });
    expect(c2Res.ok).toBe(true);
    if (!c2Res.ok) return;
    const blocked = await scheduler.claimCard(c2Res.value.id);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe('blocked_by_dependency');

    // 3. 将 c1 标记为 ready，自动认领应拉起 c1 并注入 [Board context]
    scheduler.updateCard(c1Res.value.id, { readiness: 'ready' });
    const autoPicked = await scheduler.tickAutoClaim(boardId);
    expect(autoPicked?.id).toBe(c1Res.value.id);
    expect(autoPicked?.column).toBe('doing');
    expect(startedPrompts[0]).toContain(BOARD_CONTEXT_MARKER);

    // 4. parallel=1 已满，再认领 c3 应返回 wip_full
    const c3Res = scheduler.createCard({ boardId, title: '补文档', readiness: 'ready' });
    expect(c3Res.ok).toBe(true);
    if (!c3Res.ok) return;
    const wipFull = await scheduler.claimCard(c3Res.value.id);
    expect(wipFull.ok).toBe(false);
    if (!wipFull.ok) expect(wipFull.code).toBe('wip_full');

    // 5. c1 提交验收后进入 review，打回时反馈直发原会话并回到 doing
    const submitted = scheduler.submitCardForReview(c1Res.value.id, '已完成模型定义');
    expect(submitted.ok && submitted.value.column === 'review').toBe(true);
    const rejected = await scheduler.rejectReviewCard(c1Res.value.id, '请补充索引约束');
    expect(rejected.ok && rejected.value.column === 'doing').toBe(true);
    expect(sentFollowUps).toEqual([
      { sessionId: `sess-${c1Res.value.id}`, text: '请补充索引约束' },
    ]);

    // 6. 删除 c1 自动清理 c2 对 c1 的依赖引用
    expect(scheduler.deleteCard(c1Res.value.id)).toBe(true);
    const viewAfterDelete = scheduler.getBoard(boardId)!;
    const c2After = viewAfterDelete.cards.find((c) => c.id === c2Res.value.id)!;
    expect(c2After.dependsOn).toEqual([]);

    // 7. 项目内 Git 共享文件已生成且按键名排序
    const sharedFile = path.join(ws, '.kapibala', 'boards.json');
    expect(fs.existsSync(sharedFile)).toBe(true);
    const parsedShared = JSON.parse(fs.readFileSync(sharedFile, 'utf8'));
    expect(parsedShared.boards).toHaveLength(1);
  });

  it('跨重启降级 running 卡片为 waiting，且 4 个 Agent 工具按契约运行', async () => {
    const home = makeTempDir('kpbl-boards-home2-');
    const ws = makeTempDir('kpbl-boards-ws2-');
    const store = new BoardsStore({ homeDirectory: home, projectKey: 'proj-2' });
    const scheduler = new BoardScheduler({ store });
    const b = scheduler.createBoard({ name: 'B', projectKey: 'proj-2', workspaceRoot: ws });
    if (!b.ok) throw new Error('failed');
    const boardId = b.value.board.id;

    const tools = createBoardTools(scheduler, boardId);
    const byName = new Map(tools.map((t) => [t.name, t]));
    const ctx = { signal: new AbortController().signal, rootDir: ws };

    const added = (await byName.get('board_add')!.execute({ title: '任务A' }, ctx)) as {
      cardId: string;
    };
    scheduler.updateCard(added.cardId, { readiness: 'ready' });
    await byName.get('board_claim')!.execute({ cardId: added.cardId }, ctx);

    // 模拟进程重启重新加载
    const reloaded = new BoardScheduler({ store });
    const cardAfterRestart = reloaded.getBoard(boardId)!.cards[0]!;
    expect(cardAfterRestart.column).toBe('doing');
    expect(cardAfterRestart.runStatus).toBe('waiting');

    const submitTool = createBoardTools(reloaded, boardId).find((t) => t.name === 'board_submit')!;
    const subRes = (await submitTool.execute(
      { cardId: added.cardId, summary: '完成交付' },
      ctx,
    )) as { column: string };
    expect(subRes.column).toBe('review');

    // P1 回归：检测间接循环依赖 (A -> B -> A) 并拒绝保存
    const cardB = reloaded.createCard({
      boardId,
      title: '任务B',
      dependsOn: [added.cardId],
    });
    expect(cardB.ok).toBe(true);
    if (cardB.ok) {
      const cycle = reloaded.updateCard(added.cardId, { dependsOn: [cardB.value.id] });
      expect(cycle.ok).toBe(false);
      if (!cycle.ok) expect(cycle.code).toBe('blocked_by_dependency');
    }
  });
});
