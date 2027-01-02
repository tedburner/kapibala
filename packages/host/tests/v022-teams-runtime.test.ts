import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProfile } from '@kiturone/kapibala';
import { afterEach, describe, expect, it } from 'vitest';
import { buildNewBoardCard } from '../src/host/boards/helpers.js';
import { planSharedImport } from '../src/host/boards/shared.js';
import { BoardsStore } from '../src/host/boards/store.js';
import {
  type ExternalBudgetLayer,
  TeamBoardService,
  TeamRuntime,
  assertCardAssignmentCurrent,
  buildTeamFormationPlan,
  parseJsonlWithTailRepair,
} from '../src/host/teams/index.js';

const temps: string[] = [];
function makeHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-v022-teams-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const BOT_A = 'bot_11111111-1111-4111-8111-111111111111';
const BOT_B = 'bot_22222222-2222-4222-8222-222222222222';
const BOT_C = 'bot_33333333-3333-4333-8333-333333333333';

const pricedModel: ModelProfile = {
  id: 'm1',
  name: 'Test Model',
  provider: 'openai-compatible',
  modelName: 'gpt-test',
  baseURL: 'http://127.0.0.1:1',
  apiKeyEnv: 'NONE',
  contextWindow: 1000,
  maxOutputTokens: 100,
  pricing: { currency: 'USD', inputPerMillion: 10, outputPerMillion: 20 },
};

describe('v0.2.2 Host Teams 运行时、群聊 A+B、共享知识、联合预算与 Boards v4', () => {
  it('JSONL 仅容忍尾部半行修复，中段损坏直接报错', () => {
    const partial = '{"seq":1}\n{"seq":2';
    const repaired = parseJsonlWithTailRepair<{ seq: number }>(partial);
    expect(repaired.records).toEqual([{ seq: 1 }]);
    expect(repaired.repairedRaw).toBe('{"seq":1}\n');
    expect(() => parseJsonlWithTailRepair('{"seq":1}\n{bad\n{"seq":3}\n')).toThrow(
      'TEAM_JSONL_CORRUPT',
    );
  });

  it('群聊 A(lead_only) 接力、B(triage) 降级与系统回执、Stop 截断、快照与幂等摘要回传', async () => {
    const home = makeHome();
    const activeBots = new Set([BOT_A, BOT_B, BOT_C]);
    const replies: string[] = [];

    const runtime = new TeamRuntime({
      homeDirectory: home,
      isProjectTrusted: (pk) => pk === 'proj_a',
      isBotActive: (id) => activeBots.has(id),
      routeTriage: async ({ userPrompt }) => {
        if (userPrompt.includes('预算失败')) throw Error('TEAM_BUDGET_EXHAUSTED');
        if (userPrompt.includes('双人')) return [{ memberKey: 'api' }, { memberKey: 'qa' }];
        return []; // 空集触发降级 Lead
      },
      executeMember: async ({ member, turn }) => {
        replies.push(`${member.memberKey}:${turn.triggerKind}`);
        if (member.memberKey === 'arch' && turn.handoffDepth === 0) {
          return { body: '方案已定，请 @api-bot 补充接口定义' };
        }
        return { body: `${member.memberKey} 已补充完成` };
      },
    });

    const team = runtime.profiles.create('op-create', {
      slug: 'backend-team',
      name: '后端研发团队',
      leadMemberKey: 'arch',
      members: [
        { memberKey: 'arch', handle: 'arch', kind: 'bot', botId: BOT_A, roleTitle: '架构师' },
        { memberKey: 'api', handle: 'api-bot', kind: 'bot', botId: BOT_B, roleTitle: '接口工程' },
        { memberKey: 'qa', handle: 'qa', kind: 'bot', botId: BOT_C, roleTitle: '测试验证' },
      ],
      allowedProjectKeys: ['proj_a'],
      defaultChatDispatchMode: 'lead_only',
    });

    // 幂等重放返回同一团队，异参冲突
    expect(
      runtime.profiles.create('op-create', {
        slug: 'backend-team',
        name: '后端研发团队',
        leadMemberKey: 'arch',
        members: team.members,
        allowedProjectKeys: ['proj_a'],
        defaultChatDispatchMode: 'lead_only',
      }).teamId,
    ).toBe(team.teamId);

    const thread = runtime.chat.createThread('op-th', {
      teamId: team.teamId,
      title: '游标分页讨论',
      projectKey: 'proj_a',
    });

    // 模式 A：仅唤醒 Lead，Lead 回复中 @api-bot 自动接力唤醒 api
    await runtime.chat.postHumanMessage('op-m1', {
      teamId: team.teamId,
      threadId: thread.threadId,
      body: '给查询接口加游标分页',
    });
    await runtime.chat.drainTurns(team.teamId, thread.threadId);
    expect(replies).toEqual(['arch:lead_default', 'api:handoff']);

    // 切换到模式 B（triage）
    runtime.chat.updateThread('op-mode', team.teamId, thread.threadId, { dispatchMode: 'triage' });
    replies.length = 0;
    await runtime.chat.postHumanMessage('op-m2', {
      teamId: team.teamId,
      threadId: thread.threadId,
      body: '双人看下数据库索引和测试用例',
    });
    await runtime.chat.drainTurns(team.teamId, thread.threadId);
    expect(replies).toEqual(['api:triage', 'qa:triage']);

    // 模式 B 硬预算失败输出系统回执，不静默绕过
    replies.length = 0;
    await runtime.chat.postHumanMessage('op-m3', {
      teamId: team.teamId,
      threadId: thread.threadId,
      body: '预算失败测试',
    });
    const listAfterBudget = runtime.chat.listMessages(team.teamId, thread.threadId).messages;
    expect(
      listAfterBudget.some((m) => m.kind === 'system' && m.body.includes('TEAM_BUDGET_EXHAUSTED')),
    ).toBe(true);

    // 冻结快照与幂等摘要回传
    const firstMsgId = listAfterBudget[0]!.messageId;
    const snap = runtime.chat.createContextSnapshot('op-snap', {
      teamId: team.teamId,
      threadId: thread.threadId,
      messageIds: [firstMsgId],
    });
    expect(snap.projectKey).toBe('proj_a');
    expect(
      runtime.chat.appendSummaryDelivery({
        teamId: team.teamId,
        threadId: thread.threadId,
        deliveryKey: 'swarm:run1:1:ready',
        kind: 'swarm_summary',
        body: '验证通过',
        linkedRunId: 'run1',
      }),
    ).toBeDefined();
    expect(
      runtime.chat.appendSummaryDelivery({
        teamId: team.teamId,
        threadId: thread.threadId,
        deliveryKey: 'swarm:run1:1:ready',
        kind: 'swarm_summary',
        body: '重复回传应忽略',
      }),
    ).toBeUndefined();

    // Stop 推进水位
    const stopped = runtime.chat.stopThread('op-stop', team.teamId, thread.threadId);
    expect(stopped.stoppedThroughSequence).toBe(stopped.lastSeq);
  });

  it('按项目隔离团队共享知识与 LIFO 单步撤销，凭据明文与伪造来源直接拒绝', async () => {
    const home = makeHome();
    const runtime = new TeamRuntime({
      homeDirectory: home,
      isProjectTrusted: (pk) => pk === 'proj_a' || pk === 'proj_b',
      isBotActive: () => true,
      executeMember: async () => ({ body: 'ok' }),
    });
    const team = runtime.profiles.create('op-t', {
      slug: 'mem-team',
      name: '知识团队',
      leadMemberKey: 'arch',
      members: [
        { memberKey: 'arch', handle: 'arch', kind: 'bot', botId: BOT_A, roleTitle: 'Lead' },
      ],
      allowedProjectKeys: ['proj_a', 'proj_b'],
    });
    const threadA = runtime.chat.createThread('op-ta', {
      teamId: team.teamId,
      title: 'A 房间',
      projectKey: 'proj_a',
    });
    const posted = await runtime.chat.postHumanMessage('op-pa', {
      teamId: team.teamId,
      threadId: threadA.threadId,
      body: '整理分页规范',
    });
    const realTurnId = posted.turns[0]!.turnId;

    // 跨项目伪造 originProjectKey 直接拒绝
    expect(() =>
      runtime.memory.propose({
        teamId: team.teamId,
        originProjectKey: 'proj_b',
        sourceThreadId: threadA.threadId,
        sourceTurnId: realTurnId,
        proposerMemberKey: 'arch',
        proposedMarkdown: '# 跨项目注入',
        rationale: 'spoof',
      }),
    ).toThrow('TEAM_PROJECT_MISMATCH');

    // 含明文密钥直接拒绝
    const syntheticKey = ['sk', '1234567890abcdef1234567890abcdef'].join('-');
    expect(() =>
      runtime.memory.propose({
        teamId: team.teamId,
        originProjectKey: 'proj_a',
        sourceThreadId: threadA.threadId,
        sourceTurnId: realTurnId,
        proposerMemberKey: 'arch',
        proposedMarkdown: `OPENAI_API_KEY=${syntheticKey}`,
        rationale: 'test',
      }),
    ).toThrow();

    // 项目 A 提议仅落在 proj_a 切片，proj_b 不可见
    const p1 = runtime.memory.propose({
      teamId: team.teamId,
      sourceThreadId: threadA.threadId,
      sourceTurnId: realTurnId,
      proposerMemberKey: 'arch',
      proposedMarkdown: '# 项目 A 规范\n- 使用游标分页',
      rationale: '沉淀分页约定',
    });
    expect(p1.scope).toEqual({ kind: 'project', projectKey: 'proj_a' });
    expect(runtime.memory.listProposals(team.teamId, new Set(['proj_b']))).toHaveLength(0);

    const applied = runtime.memory.resolve('op-apply', {
      teamId: team.teamId,
      proposalId: p1.proposalId,
      action: 'apply',
    });
    expect(applied.status).toBe('applied');
    expect(runtime.memory.read(team.teamId, { kind: 'project', projectKey: 'proj_a' })).toContain(
      '游标分页',
    );
    expect(runtime.memory.read(team.teamId, { kind: 'project', projectKey: 'proj_b' })).toBe('');

    const reverted = runtime.memory.revert('op-rev', team.teamId, p1.proposalId);
    expect(reverted.status).toBe('reverted');
    expect(runtime.memory.read(team.teamId, { kind: 'project', projectKey: 'proj_a' })).toBe('');
  });

  it('JointBudgetCoordinator 原子回滚与准入/结算分离（发送后暂停仍可结算原票据）', () => {
    const home = makeHome();
    const runtime = new TeamRuntime({
      homeDirectory: home,
      isProjectTrusted: () => true,
      isBotActive: () => true,
    });
    const team = runtime.profiles.create('op-b', {
      slug: 'budget-team',
      name: '预算团队',
      leadMemberKey: 'arch',
      members: [
        { memberKey: 'arch', handle: 'arch', kind: 'bot', botId: BOT_A, roleTitle: 'Lead' },
      ],
      dailyBudget: { amount: 1, currency: 'USD', onUnknownPrice: 'block' },
    });

    // 内层 Bot 拒绝时自动回滚 Team 层预留
    const failingLayer: ExternalBudgetLayer = {
      layer: 'bot',
      reserve: () => {
        throw Error('BOT_BUDGET');
      },
      rollback: () => {},
      settle: () => {},
    };
    expect(() =>
      runtime.budget.reserve({
        teamId: team.teamId,
        model: pricedModel,
        outputTokens: 100,
        layers: [failingLayer],
      }),
    ).toThrow('BOT_BUDGET');
    expect(runtime.budget.list(team.teamId)[0]?.reservedMicros ?? 0).toBe(0);

    // 正常预留并标记已发送 -> 暂停团队 -> 仍允许凭原票据完成真实结算
    const ticket = runtime.budget.reserve({
      teamId: team.teamId,
      model: pricedModel,
      outputTokens: 100,
    });
    runtime.budget.markSent(ticket);
    runtime.profiles.setStatus('op-pause', team.teamId, 'paused', team.revision);
    runtime.budget.settle(ticket, pricedModel, {
      promptTokens: 500,
      completionTokens: 50,
      totalTokens: 550,
    });
    const summary = runtime.budget.list(team.teamId)[0]!;
    expect(summary.reservedMicros).toBe(0);
    expect(summary.spentMicros).toBeGreaterThan(0);
  });

  it('Legion 四阵型映射与同 botId 自验拦截', () => {
    const home = makeHome();
    const runtime = new TeamRuntime({
      homeDirectory: home,
      isProjectTrusted: () => true,
      isBotActive: () => true,
    });
    const team = runtime.profiles.create('op-f', {
      slug: 'form-team',
      name: '阵型团队',
      leadMemberKey: 'arch',
      members: [
        { memberKey: 'arch', handle: 'arch', kind: 'bot', botId: BOT_A, roleTitle: 'Lead' },
        { memberKey: 'dev', handle: 'dev', kind: 'bot', botId: BOT_B, roleTitle: 'Dev' },
        { memberKey: 'qa', handle: 'qa', kind: 'bot', botId: BOT_C, roleTitle: 'QA' },
      ],
    });
    const relay = buildTeamFormationPlan({
      team,
      goal: '实现分页',
      strategy: 'relay',
      botRevisions: { [BOT_A]: 1, [BOT_B]: 1, [BOT_C]: 1 },
      verifierMemberKey: 'qa',
    });
    expect(relay.plan.parallel).toBe(1);
    expect(relay.plan.tasks[1]!.dependsOn).toEqual(['work_1']);
    expect(relay.assignments).toHaveLength(2);

    // 同一 botId 不可通过不同 memberKey 自验
    const dupTeam = runtime.profiles.create('op-dup', {
      slug: 'dup-team',
      name: '自验拦截',
      leadMemberKey: 'w1',
      members: [
        { memberKey: 'w1', handle: 'w1', kind: 'bot', botId: BOT_A, roleTitle: 'W' },
        { memberKey: 'v1', handle: 'v1', kind: 'bot', botId: BOT_A, roleTitle: 'V' },
      ],
    });
    expect(() =>
      buildTeamFormationPlan({
        team: dupTeam,
        goal: '测试自验',
        botRevisions: { [BOT_A]: 1 },
        verifierMemberKey: 'v1',
      }),
    ).toThrow('SWARM_BOT_SELF_VERIFICATION');
  });

  it('Boards v4 单向升级、共享脱敏导入 unbound_team 与两阶段改派冻结', () => {
    const home = makeHome();
    const workspace = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-v022-ws-')),
    );
    temps.push(workspace);
    const runtime = new TeamRuntime({
      homeDirectory: home,
      isProjectTrusted: () => true,
      isBotActive: () => true,
    });
    const team = runtime.profiles.create('op-bt', {
      slug: 'board-team',
      name: '看板团队',
      leadMemberKey: 'arch',
      members: [
        { memberKey: 'arch', handle: 'arch', kind: 'bot', botId: BOT_A, roleTitle: 'Lead' },
      ],
      allowedProjectKeys: ['proj_x'],
    });
    const boards = new BoardsStore({ homeDirectory: home, projectKey: 'proj_x' });
    const now = Date.now();
    const board = {
      id: 'b1',
      name: '主看板',
      projectKey: 'proj_x',
      workspaceRoot: workspace,
      autoClaim: false,
      parallel: 3,
      defaultWorktree: true,
      defaultAgent: 'native',
      syncToProject: true,
      createdAt: now,
      updatedAt: now,
    };
    const card = buildNewBoardCard('b1', [], 'c1', now, {
      title: '支持团队指派',
      body: '正文',
    });
    boards.save({
      version: 1,
      boards: [board],
      cards: [{ ...card, assignee: { kind: 'bot', botId: BOT_A }, assigneeLabel: 'BotA' }],
    });
    expect(boards.load().version).toBe(3);

    // 两阶段改派给 Team -> 升至 v4，递增 assignmentRevision，旧回调被拒绝
    const teamBoards = new TeamBoardService(runtime.profiles, {
      isProjectTrusted: () => true,
      isBotActive: () => true,
    });
    const frozen = teamBoards.beginReassignmentFreeze(boards, 'c1', {
      kind: 'team',
      teamId: team.teamId,
    });
    expect(() => assertCardAssignmentCurrent(frozen.card, 0)).toThrow('BOARD_CARD_FREEZING');
    const reassigned = teamBoards.commitReassignment(boards, {
      cardId: 'c1',
      projectKey: 'proj_x',
      freezeGeneration: frozen.freezeGeneration,
      targetAssignee: { kind: 'team', teamId: team.teamId },
      assigneeLabel: team.name,
    });
    expect(boards.load().version).toBe(4);
    expect(reassigned.assignmentRevision).toBe(1);
    expect(() => assertCardAssignmentCurrent(reassigned, 0)).toThrow('BOARD_ASSIGNMENT_STALE');

    // 共享文件为 v4 且不含 teamId 明文
    const sharedFile = path.join(workspace, '.kapibala', 'boards.json');
    const sharedRaw = fs.readFileSync(sharedFile, 'utf8');
    expect(sharedRaw).not.toContain(team.teamId);
    expect(JSON.parse(sharedRaw).version).toBe(4);

    // 另一宿主导入共享文件后，Team 卡自动锁定为 unbound_team + draft
    const home2 = makeHome();
    const boards2 = new BoardsStore({ homeDirectory: home2, projectKey: 'proj_x' });
    const plan = planSharedImport(workspace, 'proj_x', boards2.load());
    expect(plan.preview.added).toContain('c1');
    boards2.save(plan.ledger);
    const importedCard = boards2.load().cards.find((c) => c.id === 'c1')!;
    expect(importedCard.bindingState).toBe('unbound_team');
    expect(importedCard.readiness).toBe('draft');
  });
});
