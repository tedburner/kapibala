import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProfile } from '@kiturone/kapibala';
import { afterEach, describe, expect, it } from 'vitest';
import { buildNewBoardCard } from '../src/host/boards/helpers.js';
import { planSharedImport } from '../src/host/boards/shared.js';
import { BoardsStore } from '../src/host/boards/store.js';
import { SwarmHistory, swarmRecordPath } from '../src/host/swarm/history.js';
import { SwarmService } from '../src/host/swarm/service.js';
import {
  type ExternalBudgetLayer,
  TeamBoardService,
  TeamRuntime,
  buildTeamFormationPlan,
} from '../src/host/teams/index.js';

const temps: string[] = [];
const makeHome = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-v022-reg-'));
  temps.push(dir);
  return dir;
};

const BOT_A = 'bot_11111111-1111-4111-8111-111111111111';
const BOT_B = 'bot_22222222-2222-4222-8222-222222222222';
const BOT_C = 'bot_33333333-3333-4333-8333-333333333333';

const pricedModel: ModelProfile = {
  id: 'm1',
  name: 'Priced',
  provider: 'openai-compatible',
  modelName: 'gpt-4o-mini',
  baseURL: 'http://127.0.0.1:1',
  apiKeyEnv: 'NONE',
  contextWindow: 16_000,
  maxOutputTokens: 2048,
  pricing: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 2 },
};

const unpricedModel: ModelProfile = {
  id: 'm2',
  name: 'Unpriced',
  provider: 'openai-compatible',
  modelName: 'custom-unpriced',
  baseURL: 'http://127.0.0.1:1',
  apiKeyEnv: 'NONE',
  contextWindow: 16_000,
  maxOutputTokens: 2048,
};

afterEach(() => {
  while (temps.length > 0) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('v0.2.2 Codex 审查回归验证套件', () => {
  it('未装配 executeMember 时 postHumanMessage 明确拒绝 TEAM_EXECUTOR_UNAVAILABLE', async () => {
    const home = makeHome();
    const runtime = new TeamRuntime({
      homeDirectory: home,
      isProjectTrusted: () => true,
      isBotActive: () => true,
    });
    const team = runtime.profiles.create('op-noexec', {
      slug: 'noexec-team',
      name: '无执行器团队',
      leadMemberKey: 'arch',
      members: [
        { memberKey: 'arch', handle: 'arch', kind: 'bot', botId: BOT_A, roleTitle: 'Lead' },
      ],
    });
    const thread = runtime.chat.createThread('op-t', { teamId: team.teamId, title: '讨论' });
    await expect(
      runtime.chat.postHumanMessage('op-m', {
        teamId: team.teamId,
        threadId: thread.threadId,
        body: 'hello',
      }),
    ).rejects.toThrow('TEAM_EXECUTOR_UNAVAILABLE');
  });

  it('跨进程车道租约互斥、租约过期转 interrupted 仅允许手动 retryTurn，且损坏的 threads/index.json 自动重建', async () => {
    const home = makeHome();
    let clock = 1_000_000;
    let releaseFirst!: () => void;
    const firstRunning = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let startedFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      startedFirst = resolve;
    });

    const rt1 = new TeamRuntime({
      homeDirectory: home,
      isProjectTrusted: () => true,
      isBotActive: () => true,
      now: () => clock,
      executeMember: async () => {
        startedFirst();
        await firstRunning;
        return { body: 'first-done' };
      },
    });
    const team = rt1.profiles.create('op-lease-team', {
      slug: 'lease-team',
      name: '租约团队',
      leadMemberKey: 'arch',
      members: [
        { memberKey: 'arch', handle: 'arch', kind: 'bot', botId: BOT_A, roleTitle: 'Lead' },
      ],
    });
    const thread = rt1.chat.createThread('op-lease-th', { teamId: team.teamId, title: '跨进程' });

    // 破坏 threads/index.json 后仍能自动扫描恢复
    const idxFile = path.join(home, '.kapibala', 'teams', team.teamId, 'threads', 'index.json');
    fs.writeFileSync(idxFile, '{broken-json', 'utf8');
    expect(rt1.chat.listThreads(team.teamId).map((t) => t.threadId)).toEqual([thread.threadId]);

    const posted = await rt1.chat.postHumanMessage('op-p1', {
      teamId: team.teamId,
      threadId: thread.threadId,
      body: '启动长回合',
    });
    await firstStarted;

    // 第二实例在租约未过期时无法抢占同一车道
    let secondCalls = 0;
    const rt2 = new TeamRuntime({
      homeDirectory: home,
      isProjectTrusted: () => true,
      isBotActive: () => true,
      now: () => clock,
      executeMember: async () => {
        secondCalls++;
        return { body: 'second-done' };
      },
    });
    await rt2.chat.drainTurns(team.teamId, thread.threadId);
    expect(secondCalls).toBe(0);

    // 时钟推进超过 30s 租约窗口 -> 过期租约被回收为 interrupted，且不自动重放
    clock += 45_000;
    await rt2.chat.drainTurns(team.teamId, thread.threadId);
    expect(secondCalls).toBe(0);
    const afterExpire = rt2.chat.listMessages(team.teamId, thread.threadId);
    expect(afterExpire.turns.find((t) => t.turnId === posted.turns[0]!.turnId)?.status).toBe(
      'interrupted',
    );

    // 显式手动 retryTurn 后由第二实例完成执行
    rt2.chat.retryTurn('op-retry', team.teamId, thread.threadId, posted.turns[0]!.turnId);
    await rt2.chat.drainTurns(team.teamId, thread.threadId);
    expect(secondCalls).toBe(1);
    releaseFirst();
  });

  it('Triage 模式并发重放相同 operationId 仅首次认领者调用路由，不产生重复调用与重复回合', async () => {
    const home = makeHome();
    let routeCalls = 0;
    let releaseRoute!: () => void;
    const routeGate = new Promise<void>((resolve) => {
      releaseRoute = resolve;
    });
    const rt1 = new TeamRuntime({
      homeDirectory: home,
      isProjectTrusted: () => true,
      isBotActive: () => true,
      routeTriage: async () => {
        routeCalls++;
        await routeGate;
        return [{ memberKey: 'dev' }];
      },
      executeMember: async () => ({ body: 'routed-reply' }),
    });
    const rt2 = new TeamRuntime({
      homeDirectory: home,
      isProjectTrusted: () => true,
      isBotActive: () => true,
      routeTriage: async () => {
        routeCalls++;
        return [{ memberKey: 'dev' }];
      },
      executeMember: async () => ({ body: 'routed-reply' }),
    });
    const team = rt1.profiles.create('op-tr-t', {
      slug: 'triage-replay',
      name: '分流防重放',
      leadMemberKey: 'arch',
      defaultChatDispatchMode: 'triage',
      members: [
        { memberKey: 'arch', handle: 'arch', kind: 'bot', botId: BOT_A, roleTitle: 'Lead' },
        { memberKey: 'dev', handle: 'dev', kind: 'bot', botId: BOT_B, roleTitle: 'Dev' },
      ],
    });
    const thread = rt1.chat.createThread('op-tr-th', { teamId: team.teamId, title: '分流' });
    const p1 = rt1.chat.postHumanMessage('op-same-id', {
      teamId: team.teamId,
      threadId: thread.threadId,
      body: '请看看架构',
    });
    // 在 rt1 路由尚未返回时，rt2 并发重放相同 operationId
    const r2 = await rt2.chat.postHumanMessage('op-same-id', {
      teamId: team.teamId,
      threadId: thread.threadId,
      body: '请看看架构',
    });
    releaseRoute();
    const r1 = await p1;
    expect(routeCalls).toBe(1);
    expect(r1.turns).toHaveLength(1);
    expect(r2.turns).toHaveLength(0);
  });

  it('JointBudgetCoordinator 持久化联合账本崩溃对账与 warn_only 回滚', () => {
    const home = makeHome();
    const rt = new TeamRuntime({
      homeDirectory: home,
      isProjectTrusted: () => true,
      isBotActive: () => true,
    });
    const team = rt.profiles.create('op-jb', {
      slug: 'joint-reconcile',
      name: '联合对账',
      leadMemberKey: 'arch',
      members: [
        { memberKey: 'arch', handle: 'arch', kind: 'bot', botId: BOT_A, roleTitle: 'Lead' },
      ],
      dailyBudget: { amount: 5, currency: 'USD', onUnknownPrice: 'warn_only' },
    });

    // warn_only 下内层失败必须回滚 unpricedCount
    const failBot: ExternalBudgetLayer = {
      layer: 'bot',
      reserve: () => {
        throw Error('BOT_LIMIT');
      },
      rollback: () => {},
      settle: () => {},
    };
    expect(() =>
      rt.budget.reserve({
        teamId: team.teamId,
        model: unpricedModel,
        outputTokens: 100,
        layers: [failBot],
      }),
    ).toThrow('BOT_LIMIT');
    expect(rt.budget.list(team.teamId)[0]?.unpricedCount ?? 0).toBe(0);

    // 预留后模拟崩溃：未发送的 reserved 回滚，已发送的 sent 标记 unknown
    const botRolledBack: string[] = [];
    const botMarkedUnknown: string[] = [];
    const okBot: ExternalBudgetLayer = {
      layer: 'bot',
      reserve: () => ({ reserved: true, currency: 'USD' }),
      rollback: (id) => botRolledBack.push(id),
      settle: () => {},
      markUnknown: (id) => botMarkedUnknown.push(id),
    };
    const tReserved = rt.budget.reserve({
      teamId: team.teamId,
      model: pricedModel,
      outputTokens: 100,
      layers: [okBot],
    });
    const tSent = rt.budget.reserve({
      teamId: team.teamId,
      model: pricedModel,
      outputTokens: 100,
      layers: [okBot],
    });
    rt.budget.markSent(tSent);

    // 租约未过期时对账绝不误杀存活宿主在途票据
    expect(rt.budget.reconcilePending(team.teamId, { bot: okBot })).toEqual({
      rolledBack: 0,
      markedUnknown: 0,
      pendingRetry: 0,
    });
    // 显式强制/过期后对账正确回滚 reserved 并标记 sent 为 unknown
    const reconciled = rt.budget.reconcilePending(team.teamId, { bot: okBot }, { force: true });
    expect(reconciled).toEqual({ rolledBack: 1, markedUnknown: 1, pendingRetry: 0 });
    expect(botRolledBack).toEqual([tReserved.attemptRequestId]);
    expect(botMarkedUnknown).toEqual([tSent.attemptRequestId]);
  });

  it('Legion staged_review 生成真实 stage_reviewer 节点，且拦截非法 verifier 与超限 workers', () => {
    const home = makeHome();
    const rt = new TeamRuntime({
      homeDirectory: home,
      isProjectTrusted: () => true,
      isBotActive: () => true,
    });
    const team = rt.profiles.create('op-sr', {
      slug: 'staged-team',
      name: '分阶段审校',
      leadMemberKey: 'arch',
      members: [
        { memberKey: 'arch', handle: 'arch', kind: 'bot', botId: BOT_A, roleTitle: 'Lead' },
        { memberKey: 'dev', handle: 'dev', kind: 'bot', botId: BOT_B, roleTitle: 'Dev' },
        { memberKey: 'qa', handle: 'qa', kind: 'bot', botId: BOT_C, roleTitle: 'QA' },
      ],
    });
    const staged = buildTeamFormationPlan({
      team,
      goal: '分阶段改造',
      strategy: 'staged_review',
      botRevisions: { [BOT_A]: 1, [BOT_B]: 1, [BOT_C]: 1 },
      verifierMemberKey: 'qa',
    });
    expect(staged.plan.tasks.some((t) => t.role === 'stage_reviewer')).toBe(true);
    expect(() =>
      buildTeamFormationPlan({
        team,
        goal: '未知验收者',
        botRevisions: { [BOT_A]: 1, [BOT_B]: 1, [BOT_C]: 1 },
        verifierMemberKey: 'ghost',
      }),
    ).toThrow('TEAM_VERIFIER_NOT_FOUND');

    const bigTeam = rt.profiles.create('op-big', {
      slug: 'big-team',
      name: '超限团队',
      leadMemberKey: 'm1',
      members: [
        { memberKey: 'm1', handle: 'm1', kind: 'bot', botId: BOT_A, roleTitle: 'Lead' },
        ...Array.from({ length: 6 }, (_, i) => ({
          memberKey: `m${i + 2}`,
          handle: `m${i + 2}`,
          kind: 'agent' as const,
          agentId: `ag_${i + 2}`,
          roleTitle: `R${i + 2}`,
        })),
      ],
    });
    expect(() =>
      buildTeamFormationPlan({ team: bigTeam, goal: '超限测试', botRevisions: {} }),
    ).toThrow('TEAM_TOO_MANY_WORKERS');
  });

  it('BoardsStore 首次冻结 doing 卡可安全升级 v4、sync-state 防误报冲突，且快照可一键生成看板卡与蜂群计划', async () => {
    const home = makeHome();
    const workspace = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-v022-bws-')),
    );
    temps.push(workspace);
    const rt = new TeamRuntime({
      homeDirectory: home,
      isProjectTrusted: () => true,
      isBotActive: () => true,
      executeMember: async () => ({ body: '建议拆分分页接口' }),
    });
    const team = rt.profiles.create('op-bteam', {
      slug: 'bteam',
      name: '看板承接队',
      leadMemberKey: 'arch',
      members: [
        { memberKey: 'arch', handle: 'arch', kind: 'bot', botId: BOT_A, roleTitle: 'Lead' },
        { memberKey: 'dev', handle: 'dev', kind: 'bot', botId: BOT_B, roleTitle: 'Dev' },
      ],
      allowedProjectKeys: ['proj_k'],
    });
    const boards = rt.openBoardsStore('proj_k');
    const now = Date.now();
    const board = {
      id: 'b1',
      name: '主看板',
      projectKey: 'proj_k',
      workspaceRoot: workspace,
      autoClaim: false,
      parallel: 2,
      defaultWorktree: true,
      defaultAgent: 'native',
      syncToProject: true,
      createdAt: now,
      updatedAt: now,
    };
    const doingCard = {
      ...buildNewBoardCard('b1', [], 'c_doing', now, { title: '进行中', body: 'x' }),
      column: 'doing' as const,
      assignee: { kind: 'bot' as const, botId: BOT_A },
    };
    boards.save({ version: 1, boards: [board], cards: [doingCard] });
    expect(boards.load().version).toBe(3);

    // 首次冻结 doing 卡允许从 v3 升级至 v4
    const teamBoards = new TeamBoardService(rt.profiles, {
      isProjectTrusted: () => true,
      isBotActive: () => true,
    });
    const freeze = teamBoards.beginReassignmentFreeze(boards, 'c_doing', {
      kind: 'team',
      teamId: team.teamId,
    });
    expect(boards.load().version).toBe(4);
    teamBoards.commitReassignment(boards, {
      cardId: 'c_doing',
      projectKey: 'proj_k',
      freezeGeneration: freeze.freezeGeneration,
      targetAssignee: { kind: 'team', teamId: team.teamId },
      assigneeLabel: team.name,
    });

    // 从群聊快照一键建卡 + 生成 Legion Swarm 计划
    const thread = rt.chat.createThread('op-th', {
      teamId: team.teamId,
      title: '需求讨论',
      projectKey: 'proj_k',
    });
    const posted = await rt.chat.postHumanMessage('op-post', {
      teamId: team.teamId,
      threadId: thread.threadId,
      body: '讨论分页方案',
    });
    await rt.chat.drainTurns(team.teamId, thread.threadId);
    const snap = rt.chat.createContextSnapshot('op-snap', {
      teamId: team.teamId,
      threadId: thread.threadId,
      messageIds: [posted.message.messageId],
    });
    const swarmPlan = rt.buildSwarmPlanFromSnapshot({
      teamId: team.teamId,
      threadId: thread.threadId,
      snapshotId: snap.snapshotId,
      goal: '实现分页',
      botRevisions: { [BOT_A]: 1, [BOT_B]: 1 },
    });
    expect(swarmPlan.teamOrigin).toEqual({
      teamId: team.teamId,
      threadId: thread.threadId,
      teamRevision: team.revision,
    });
    const createdCard = rt.createBoardCardFromSnapshot(boards, {
      teamId: team.teamId,
      threadId: thread.threadId,
      snapshotId: snap.snapshotId,
      boardId: 'b1',
      title: '分页改造卡',
      operationId: 'op-card-1',
    });
    expect(createdCard.assignee).toEqual({ kind: 'team', teamId: team.teamId });
    expect(createdCard.originSnapshotId).toBe(snap.snapshotId);
    // 私有群聊正文与 snapshotId 绝不泄漏至项目共享看板 .kapibala/boards.json
    const sharedRaw = fs.readFileSync(path.join(workspace, '.kapibala', 'boards.json'), 'utf8');
    expect(sharedRaw).not.toContain(snap.snapshotId);
    expect(sharedRaw).not.toContain('讨论分页方案');
    expect(sharedRaw).not.toContain(team.teamId);
    const msgs = rt.chat.listMessages(team.teamId, thread.threadId).messages;
    expect(msgs.some((m) => m.kind === 'board_link' && m.linkedCardId === createdCard.id)).toBe(
      true,
    );

    // 导入共享看板后，rebindTeamCard 可安全重绑 unbound_team
    const home2 = makeHome();
    const boards2 = new BoardsStore({ homeDirectory: home2, projectKey: 'proj_k' });
    const plan = planSharedImport(workspace, 'proj_k', boards2.load());
    boards2.save(plan.ledger);
    const rebound = teamBoards.rebindTeamCard(boards2, createdCard.id, 'proj_k', team.teamId);
    expect(rebound.bindingState).toBeUndefined();
    expect(rebound.assignee).toEqual({ kind: 'team', teamId: team.teamId });
  });

  it('SwarmHistory 校验 v2 teamOrigin，SwarmService 恢复 v2 运行缺少 verifyTeamOrigin 直接拒绝', () => {
    const dir = makeHome();
    const badFile = path.join(dir, 'bad.json');
    fs.writeFileSync(
      badFile,
      JSON.stringify({
        version: 2,
        id: '11111111-1111-4111-8111-111111111111',
        owner: 'owner1',
        createdAt: 1,
        updatedAt: 1,
        tokens: 0,
        agents: {},
        state: {
          plan: { goal: 'g', template: 'research', parallel: 1, tasks: [] },
          tasks: [],
          posts: [],
          status: 'done',
          updatedAt: 1,
        },
        teamOrigin: { teamId: '', teamRevision: 0 },
      }),
      'utf8',
    );
    const history = new SwarmHistory(badFile);
    expect(() => history.read()).toThrow();

    const swarmOpts = {
      homeDirectory: dir,
      projectKey: 'proj_s',
      sessionId: 'sess_1',
      branchId: 'br_1',
    };
    const file = swarmRecordPath(swarmOpts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 2,
        id: '22222222-2222-4222-8222-222222222222',
        owner: 'dead-owner',
        pid: 99999999,
        startedAt: 1,
        createdAt: 1,
        updatedAt: 1,
        tokens: 0,
        agents: {},
        teamOrigin: { teamId: 'team_11111111-1111-4111-8111-111111111111', teamRevision: 1 },
        state: {
          plan: { goal: 'g', template: 'research', parallel: 1, tasks: [] },
          tasks: [],
          posts: [],
          status: 'running',
          updatedAt: 1,
        },
      }),
      'utf8',
    );
    const svc = new SwarmService({
      ...swarmOpts,
      runner: async () => ({ kind: 'submit', text: 'ok' }),
    });
    expect(() => svc.recover('22222222-2222-4222-8222-222222222222')).toThrow(
      'SWARM_TEAM_AUTH_REQUIRED',
    );
  });
});
