import type { SwarmPlan } from '@kiturone/kapibala';
import type { SwarmRoleAssignment } from '../bots/swarm.js';
import type { MemberSource } from '../bots/types.js';
import type { TeamFormationStrategy, TeamMemberRef, TeamProfile } from './types.js';

/** 阵型展开结果：包含 SwarmPlan、成员来源映射与强制防自验角色映射。 */
export interface TeamFormationPlanResult {
  readonly strategy: TeamFormationStrategy;
  readonly plan: SwarmPlan;
  readonly workerMemberKeys: readonly string[];
  readonly verifierMemberKey: string;
  readonly memberSources: Readonly<Record<string, MemberSource>>;
  readonly assignments: readonly SwarmRoleAssignment[];
}

function toMemberSource(
  member: TeamMemberRef,
  botRevisions: Readonly<Record<string, number>>,
): MemberSource {
  if (member.kind === 'agent') return { kind: 'agent', agentId: member.agentId };
  const rev = botRevisions[member.botId];
  if (!Number.isSafeInteger(rev) || (rev ?? 0) <= 0) throw Error('BOT_REVISION_MISSING');
  return { kind: 'bot', botId: member.botId, profileRevision: rev! };
}

/**
 * 将吸收自 Legion（relay/pincer/race/cover）的四种团队协作策略映射为 SwarmPlan，
 * 并强制生成写者与验证者映射（阻止同一底层 botId 通过不同 memberKey 自验）。
 */
export function buildTeamFormationPlan(options: {
  readonly team: TeamProfile;
  readonly goal: string;
  readonly strategy?: TeamFormationStrategy;
  readonly botRevisions: Readonly<Record<string, number>>;
  readonly verifierMemberKey?: string;
}): TeamFormationPlanResult {
  const { team, goal, botRevisions } = options;
  const strategy = options.strategy ?? team.defaultFormation;
  if (team.members.length < 2) throw Error('TEAM_FORMATION_NEEDS_TWO_MEMBERS');

  let verifierMember: TeamMemberRef | undefined;
  if (options.verifierMemberKey !== undefined) {
    verifierMember = team.members.find((m) => m.memberKey === options.verifierMemberKey);
    if (!verifierMember) throw Error('TEAM_VERIFIER_NOT_FOUND');
  } else {
    verifierMember =
      team.members.find((m) => m.memberKey !== team.leadMemberKey) ??
      team.members[team.members.length - 1];
  }
  if (!verifierMember) throw Error('TEAM_VERIFIER_NOT_FOUND');
  const rawWorkers = team.members.filter((m) => m.memberKey !== verifierMember.memberKey);
  if (rawWorkers.length === 0) throw Error('TEAM_FORMATION_NO_WORKERS');
  const maxWorkers = strategy === 'staged_review' ? 5 : 5;
  if (rawWorkers.length > maxWorkers) throw Error('TEAM_TOO_MANY_WORKERS');

  // staged_review 且成员 >= 3 时，拆出独立阶段审查角色节点（stage_reviewer）
  const stageReviewer =
    strategy === 'staged_review' && rawWorkers.length >= 2
      ? rawWorkers[rawWorkers.length - 1]
      : undefined;
  const workerMembers = stageReviewer ? rawWorkers.slice(0, -1) : rawWorkers;

  // 强制检查同一 botId 不能既在写者集合又担任独立验证者或阶段审查者
  for (const w of workerMembers) {
    if (w.kind !== 'bot') continue;
    if (verifierMember.kind === 'bot' && w.botId === verifierMember.botId) {
      throw Error('SWARM_BOT_SELF_VERIFICATION');
    }
    if (stageReviewer?.kind === 'bot' && w.botId === stageReviewer.botId) {
      throw Error('SWARM_BOT_SELF_VERIFICATION');
    }
  }

  const memberSources: Record<string, MemberSource> = {
    [verifierMember.memberKey]: toMemberSource(verifierMember, botRevisions),
    ...(stageReviewer
      ? { [stageReviewer.memberKey]: toMemberSource(stageReviewer, botRevisions) }
      : {}),
  };
  const tasks: SwarmPlan['tasks'] = [];
  const assignments: SwarmRoleAssignment[] = [];

  for (let i = 0; i < workerMembers.length; i++) {
    const w = workerMembers[i]!;
    memberSources[w.memberKey] = toMemberSource(w, botRevisions);
    const id = `work_${i + 1}`;
    const prevId = i > 0 ? `work_${i}` : undefined;
    const dependsOn = strategy === 'relay' && prevId ? [prevId] : [];
    const briefPrefix =
      strategy === 'compete'
        ? `[只读方案竞选 #${i + 1}] 独立提出实现方案并附依据：`
        : strategy === 'relay'
          ? `[接力阶段 #${i + 1}] 承接上游产物并推进：`
          : strategy === 'staged_review'
            ? `[阶段交付 #${i + 1}] 完成职责范围并提交阶段审查：`
            : `[并行分工 #${i + 1}] 负责职责「${w.roleTitle}」：`;
    tasks.push({
      id,
      member: w.memberKey,
      role: 'worker',
      brief: `${briefPrefix}${goal}`.slice(0, 2000),
      dependsOn,
    });
    assignments.push({
      workItemId: id,
      writerMemberId: w.memberKey,
      verifierMemberId: verifierMember.memberKey,
    });
  }

  if (stageReviewer) {
    tasks.push({
      id: 'stage_review',
      member: stageReviewer.memberKey,
      role: 'stage_reviewer',
      brief:
        '阶段性只读审查上游交付物，核对回归与边界条件；有阻断项提出返工原因，通过后交由最终验证者。',
      dependsOn: tasks.map((t) => t.id),
    });
  }

  const verifyBrief =
    strategy === 'compete'
      ? '对比各候选只读方案的优缺点、风险与可验证性，给出推荐方案供团队与用户择一采纳。'
      : strategy === 'staged_review'
        ? '逐阶段审查全部上游交付物，核对回归与边界条件；有阻断项按任务打回原作者，全部通过后出具组合结论。'
        : '独立核对全部成员产物与原始证据，列出实测结论、未验证项与剩余风险。';

  tasks.push({
    id: 'verify',
    member: verifierMember.memberKey,
    role: 'verifier',
    brief: verifyBrief,
    dependsOn: tasks.map((t) => t.id),
  });

  const template: SwarmPlan['template'] =
    strategy === 'compete' ? 'research' : strategy === 'staged_review' ? 'review' : 'parallel';

  const plan: SwarmPlan = {
    goal: goal.slice(0, 8000),
    template,
    parallel: strategy === 'relay' ? 1 : Math.min(4, Math.max(1, workerMembers.length)),
    tasks,
  };

  return {
    strategy,
    plan,
    workerMemberKeys: workerMembers.map((w) => w.memberKey),
    verifierMemberKey: verifierMember.memberKey,
    memberSources,
    assignments,
  };
}
