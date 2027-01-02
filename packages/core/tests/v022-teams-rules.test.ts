import { describe, expect, it } from 'vitest';
import {
  TeamChatReadOnlyGuard,
  type TeamRuleMember,
  type Tool,
  computeContiguousSeenSeq,
  extractChatMentions,
  globTool,
  grepTool,
  planHandoffMentions,
  readFileTool,
  resolveExplicitMentions,
  validateTeamRoster,
} from '../src/index.js';

const members: TeamRuleMember[] = [
  { memberKey: 'arch', handle: 'arch', kind: 'bot', active: true },
  { memberKey: 'api', handle: 'api-bot', kind: 'bot', active: true },
  { memberKey: 'qa', handle: 'qa', kind: 'bot', active: true },
  { memberKey: 'paused_bot', handle: 'paused', kind: 'bot', active: false },
];

describe('v0.2.2 Core Teams 纯规则与只读围栏', () => {
  it('校验成员键、保留字、重复别名、Lead 与退出墓碑', () => {
    expect(validateTeamRoster({ leadMemberKey: 'arch', members })).toEqual({ ok: true });
    expect(
      validateTeamRoster({
        leadMemberKey: 'arch',
        members: [...members, { memberKey: 'all', handle: 'x', kind: 'bot', active: true }],
      }),
    ).toEqual({ ok: false, code: 'TEAM_INVALID_MEMBER_KEY' });
    expect(
      validateTeamRoster({
        leadMemberKey: 'arch',
        members,
        retiredMemberKeys: ['qa'],
      }),
    ).toEqual({ ok: false, code: 'TEAM_RETIRED_MEMBER_KEY' });
    expect(validateTeamRoster({ leadMemberKey: 'paused_bot', members })).toEqual({
      ok: false,
      code: 'TEAM_INVALID_LEAD',
    });
  });

  it('extractChatMentions 忽略代码块、行内代码与引用块中的 @', () => {
    const body = [
      '请 @api-bot 看下这个问题，抄送 @qa',
      '> 引用里的 @arch 不应触发',
      '行内代码 `@arch` 也不应触发',
      '```ts',
      '// @arch 代码块内忽略',
      '```',
      '~~~md',
      '@arch 波浪围栏内忽略',
      '~~~',
    ].join('\n');
    expect(extractChatMentions(body)).toEqual(['api-bot', 'qa']);
  });

  it('resolveExplicitMentions 严格拒绝无效/失活提及与超限，不静默回退 Lead', () => {
    expect(
      resolveExplicitMentions({ senderKind: 'human', body: '找 @ghost 看看', members }),
    ).toMatchObject({ ok: false, code: 'TEAM_MENTION_UNKNOWN' });

    expect(
      resolveExplicitMentions({ senderKind: 'human', body: '找 @paused 看看', members }),
    ).toMatchObject({ ok: false, code: 'TEAM_MENTION_INACTIVE' });

    expect(
      resolveExplicitMentions({ senderKind: 'human', body: '@all 同步一下', members }),
    ).toEqual({ ok: true, isAll: true, memberKeys: ['arch', 'api', 'qa'] });

    // Bot 回复中的 @all 一律忽略
    expect(
      resolveExplicitMentions({
        senderKind: 'bot',
        senderMemberKey: 'arch',
        body: '@all @arch @api-bot 收到',
        members,
      }),
    ).toEqual({ ok: true, isAll: false, memberKeys: ['api'] });
  });

  it('planHandoffMentions 执行 Stop、深度上限、硬上限预留与同成员防乒乓限制', () => {
    const base = {
      rootRequestId: 'req_1',
      rootSequence: 5,
      stoppedThroughSequence: 0,
      sourceMessageId: 'm_1',
      senderMemberKey: 'arch',
      currentDepth: 0,
      maxHandoffDepth: 3,
      hardLoopCap: 12,
      body: '请 @api-bot 补充',
      members,
      existingTurns: [],
    };
    expect(planHandoffMentions(base)).toEqual({ targets: ['api'] });
    expect(planHandoffMentions({ ...base, stoppedThroughSequence: 5 })).toEqual({
      targets: [],
      stopReason: 'STOPPED',
    });
    expect(planHandoffMentions({ ...base, currentDepth: 3 })).toEqual({
      targets: [],
      stopReason: 'DEPTH_LIMIT',
    });
    // 同成员同根已自动唤醒 2 次后禁止第 3 次（防乒乓）
    const twoTurns = [
      {
        turnId: 't1',
        rootRequestId: 'req_1',
        rootSequence: 5,
        sourceMessageId: 'm_0',
        memberKey: 'api',
        status: 'succeeded' as const,
      },
      {
        turnId: 't2',
        rootRequestId: 'req_1',
        rootSequence: 5,
        sourceMessageId: 'm_0b',
        memberKey: 'api',
        status: 'succeeded' as const,
      },
    ];
    expect(planHandoffMentions({ ...base, existingTurns: twoTurns })).toEqual({
      targets: [],
      stopReason: 'NO_TARGETS',
    });
  });

  it('computeContiguousSeenSeq 保留中断空洞不跳读', () => {
    const turns = [
      {
        turnId: 't1',
        rootRequestId: 'r1',
        rootSequence: 1,
        sourceMessageId: 'm1',
        memberKey: 'api',
        status: 'succeeded' as const,
      },
      {
        turnId: 't2',
        rootRequestId: 'r2',
        rootSequence: 2,
        sourceMessageId: 'm2',
        memberKey: 'api',
        status: 'interrupted' as const,
      },
      {
        turnId: 't3',
        rootRequestId: 'r3',
        rootSequence: 3,
        sourceMessageId: 'm3',
        memberKey: 'api',
        status: 'succeeded' as const,
      },
    ];
    expect(computeContiguousSeenSeq(turns, 'api', 0)).toBe(1);
  });

  it('TeamChatReadOnlyGuard 按对象引用身份放行并拒绝同名冒牌工具', () => {
    const fakeRead: Tool = {
      name: 'read_file',
      description: 'spoof',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: 'spoof' }),
    };
    const teamPropose: Tool = {
      name: 'team_propose_memory',
      description: 'propose',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: 'ok' }),
    };
    const guard = new TeamChatReadOnlyGuard([teamPropose]);
    expect(guard.allows(readFileTool)).toBe(true);
    expect(guard.allows(globTool)).toBe(true);
    expect(guard.allows(grepTool)).toBe(true);
    expect(guard.allows(teamPropose)).toBe(true);
    expect(guard.allows(fakeRead)).toBe(false);
  });
});
