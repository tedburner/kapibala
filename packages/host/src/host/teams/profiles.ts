import { randomUUID } from 'node:crypto';
import { TEAM_CHAT_LIMITS, type TeamRuleMember, validateTeamRoster } from '@kiturone/kapibala';
import type { BotDailyBudget } from '../bots/types.js';
import { type TeamStore, type TeamTransaction, assertTeamId } from './store.js';
import type {
  TeamChatDispatchMode,
  TeamChatLimits,
  TeamFormationStrategy,
  TeamMemberRef,
  TeamProfile,
  TeamStatus,
} from './types.js';

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/** 团队成员撤权通知负载（用于加速取消本进程在途群聊车道与 Swarm 任务）。 */
export interface TeamRevocationNotice {
  readonly teamId: string;
  readonly revision: number;
  readonly reason: 'member_removed' | 'team_paused' | 'team_archived' | 'project_revoked';
  readonly removedMemberKeys?: readonly string[];
  readonly removedProjectKeys?: readonly string[];
}

export interface CreateTeamInput {
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly charter?: string;
  readonly leadMemberKey: string;
  readonly members: readonly TeamMemberRef[];
  readonly allowedProjectKeys?: readonly string[];
  readonly defaultFormation?: TeamFormationStrategy;
  readonly defaultChatDispatchMode?: TeamChatDispatchMode;
  readonly triageModelProfileId?: string;
  readonly chatLimits?: Partial<TeamChatLimits>;
  readonly dailyBudget?: BotDailyBudget;
}

export interface UpdateTeamInput {
  readonly expectedRevision: number;
  readonly name?: string;
  readonly description?: string;
  readonly charter?: string;
  readonly leadMemberKey?: string;
  readonly members?: readonly TeamMemberRef[];
  readonly allowedProjectKeys?: readonly string[];
  readonly defaultFormation?: TeamFormationStrategy;
  readonly defaultChatDispatchMode?: TeamChatDispatchMode;
  readonly triageModelProfileId?: string | null;
  readonly chatLimits?: Partial<TeamChatLimits>;
  readonly dailyBudget?: BotDailyBudget | null;
}

function normalizeLimits(input?: Partial<TeamChatLimits>): TeamChatLimits {
  const clamp = (val: number | undefined, def: number, max: number) => {
    const n = val === undefined ? def : val;
    if (!Number.isSafeInteger(n) || n < 1 || n > max) throw Error('TEAM_INVALID_CHAT_LIMITS');
    return n;
  };
  return {
    maxHandoffDepth: clamp(
      input?.maxHandoffDepth,
      TEAM_CHAT_LIMITS.defaultMaxHandoffDepth,
      TEAM_CHAT_LIMITS.maxHandoffDepth,
    ),
    hardLoopCap: clamp(
      input?.hardLoopCap,
      TEAM_CHAT_LIMITS.defaultHardLoopCap,
      TEAM_CHAT_LIMITS.maxHardLoopCap,
    ),
    maxTriageResponders: clamp(
      input?.maxTriageResponders,
      TEAM_CHAT_LIMITS.defaultMaxTriageResponders,
      TEAM_CHAT_LIMITS.maxTriageResponders,
    ),
  };
}

const FORMATIONS = new Set<TeamFormationStrategy>([
  'parallel',
  'relay',
  'compete',
  'staged_review',
]);
const DISPATCH_MODES = new Set<TeamChatDispatchMode>(['lead_only', 'triage']);

function validateEnumAndMembers(
  formation: TeamFormationStrategy | undefined,
  dispatchMode: TeamChatDispatchMode | undefined,
  members?: readonly TeamMemberRef[],
): void {
  if (formation !== undefined && !FORMATIONS.has(formation)) {
    throw Error('TEAM_INVALID_FORMATION');
  }
  if (dispatchMode !== undefined && !DISPATCH_MODES.has(dispatchMode)) {
    throw Error('TEAM_INVALID_DISPATCH_MODE');
  }
  if (members) {
    for (const m of members) {
      if (typeof m.roleTitle !== 'string' || !m.roleTitle.trim() || m.roleTitle.length > 128) {
        throw Error('TEAM_INVALID_MEMBER_ROLE');
      }
    }
  }
}

function validateBudget(budget?: BotDailyBudget): void {
  if (!budget) return;
  if (
    typeof budget.amount !== 'number' ||
    !Number.isFinite(budget.amount) ||
    budget.amount <= 0 ||
    !['USD', 'CNY'].includes(budget.currency) ||
    !['block', 'warn_only'].includes(budget.onUnknownPrice)
  ) {
    throw Error('TEAM_INVALID_BUDGET');
  }
}

/** 事务内读取团队配置，不存在则抛 TEAM_NOT_FOUND。 */
export function loadTeam(tx: TeamTransaction, teamId: string): TeamProfile {
  const raw = tx.read(`${assertTeamId(teamId)}/profile.json`);
  if (!raw) throw Error('TEAM_NOT_FOUND');
  return JSON.parse(raw) as TeamProfile;
}

function rebuildRegistry(tx: TeamTransaction): Record<string, { slug: string; revision: number }> {
  const reg: Record<string, { slug: string; revision: number }> = {};
  for (const id of tx.identities()) {
    const raw = tx.read(`${id}/profile.json`);
    if (!raw) continue;
    const profile = JSON.parse(raw) as TeamProfile;
    reg[id] = { slug: profile.slug, revision: profile.revision };
  }
  tx.write('registry.json', JSON.stringify(reg));
  return reg;
}

/** 团队身份、成员生命周期、墓碑管理与撤权广播服务。 */
export class TeamProfileService {
  private readonly revocationListeners = new Set<(notice: TeamRevocationNotice) => void>();
  private readonly changeListeners = new Set<(teamId: string, revision: number) => void>();

  constructor(
    private readonly store: TeamStore,
    private readonly deps: {
      readonly isProjectTrusted: (projectKey: string) => boolean;
      readonly isBotActive: (botId: string) => boolean;
      readonly now?: () => number;
    },
  ) {}

  onRevocation(listener: (notice: TeamRevocationNotice) => void): () => void {
    this.revocationListeners.add(listener);
    return () => this.revocationListeners.delete(listener);
  }

  onChange(listener: (teamId: string, revision: number) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private emitChange(teamId: string, revision: number): void {
    for (const listener of this.changeListeners) {
      try {
        listener(teamId, revision);
      } catch {
        /* 单个监听器异常不阻断通知 */
      }
    }
  }

  private emitRevocation(notice: TeamRevocationNotice): void {
    for (const listener of this.revocationListeners) {
      try {
        listener(notice);
      } catch {
        /* 单个监听失败不得阻断持久化撤权。 */
      }
    }
  }

  list(): TeamProfile[] {
    return this.store.transact((tx) =>
      tx
        .identities()
        .map((id) => {
          const raw = tx.read(`${id}/profile.json`);
          return raw ? (JSON.parse(raw) as TeamProfile) : undefined;
        })
        .filter((item): item is TeamProfile => Boolean(item)),
    );
  }

  get(teamId: string): TeamProfile {
    return this.store.transact((tx) => loadTeam(tx, teamId));
  }

  getCharter(teamId: string): string {
    return this.store.transact((tx) => {
      loadTeam(tx, teamId);
      return tx.read(`${assertTeamId(teamId)}/CHARTER.md`) ?? '';
    });
  }

  private toRuleMembers(members: readonly TeamMemberRef[]): TeamRuleMember[] {
    return members.map((m) => ({
      memberKey: m.memberKey,
      handle: m.handle,
      kind: m.kind,
      active: m.kind === 'bot' ? this.deps.isBotActive(m.botId) : true,
    }));
  }

  private assertProjectsTrusted(projectKeys: readonly string[]): string[] {
    const unique = [...new Set(projectKeys)];
    for (const key of unique) {
      if (!this.deps.isProjectTrusted(key)) throw Error('TEAM_PROJECT_UNTRUSTED');
    }
    return unique;
  }

  create(operationId: string, input: CreateTeamInput): TeamProfile {
    if (!SLUG_RE.test(input.slug)) throw Error('TEAM_INVALID_SLUG');
    if (!input.name.trim() || input.name.length > 120) throw Error('TEAM_INVALID_NAME');
    validateEnumAndMembers(input.defaultFormation, input.defaultChatDispatchMode, input.members);
    validateBudget(input.dailyBudget);
    const allowedProjectKeys = this.assertProjectsTrusted(input.allowedProjectKeys ?? []);
    const limits = normalizeLimits(input.chatLimits);
    const check = validateTeamRoster({
      leadMemberKey: input.leadMemberKey,
      members: this.toRuleMembers(input.members),
    });
    if (!check.ok) throw Error(check.code);

    const now = this.deps.now?.() ?? Date.now();
    return this.store.change(operationId, { op: 'create', ...input }, (tx) => {
      const reg = rebuildRegistry(tx);
      if (Object.values(reg).some((item) => item.slug === input.slug)) {
        throw Error('TEAM_SLUG_CONFLICT');
      }
      const teamId = `team_${randomUUID()}`;
      const profile: TeamProfile = {
        schemaVersion: 1,
        teamId,
        slug: input.slug,
        name: input.name.trim(),
        description: (input.description ?? '').trim().slice(0, 1000),
        status: 'active',
        revision: 1,
        memoryEpoch: 0,
        leadMemberKey: input.leadMemberKey,
        members: input.members,
        retiredMemberKeys: [],
        allowedProjectKeys,
        defaultFormation: input.defaultFormation ?? 'parallel',
        defaultChatDispatchMode: input.defaultChatDispatchMode ?? 'lead_only',
        ...(input.triageModelProfileId ? { triageModelProfileId: input.triageModelProfileId } : {}),
        chatLimits: limits,
        ...(input.dailyBudget ? { dailyBudget: input.dailyBudget } : {}),
        createdAt: now,
        updatedAt: now,
      };
      tx.write(`${teamId}/profile.json`, JSON.stringify(profile));
      tx.write(`${teamId}/CHARTER.md`, (input.charter ?? '').trim());
      rebuildRegistry(tx);
      tx.audit('host.teams', 'team.profile_changed', {
        teamId,
        revision: 1,
        decision: 'created',
      });
      return profile;
    });
  }

  update(operationId: string, teamId: string, input: UpdateTeamInput): TeamProfile {
    assertTeamId(teamId);
    validateEnumAndMembers(input.defaultFormation, input.defaultChatDispatchMode, input.members);
    if (input.dailyBudget) validateBudget(input.dailyBudget);
    const now = this.deps.now?.() ?? Date.now();
    let revocation: TeamRevocationNotice | undefined;

    const updated = this.store.change(operationId, { op: 'update', teamId, ...input }, (tx) => {
      const prev = loadTeam(tx, teamId);
      if (prev.status === 'archived') throw Error('TEAM_ARCHIVED');
      if (prev.revision !== input.expectedRevision) throw Error('TEAM_REVISION_CONFLICT');

      const nextMembers = input.members ?? prev.members;
      const nextLead = input.leadMemberKey ?? prev.leadMemberKey;
      const prevByKey = new Map(prev.members.map((m) => [m.memberKey, m]));
      for (const nextMember of nextMembers) {
        const old = prevByKey.get(nextMember.memberKey);
        if (!old) continue;
        const sameIdentity =
          old.kind === nextMember.kind &&
          (old.kind === 'bot'
            ? nextMember.kind === 'bot' && old.botId === nextMember.botId
            : nextMember.kind === 'agent' && old.agentId === nextMember.agentId);
        if (!sameIdentity) throw Error('TEAM_MEMBER_IDENTITY_IMMUTABLE');
      }

      const nextKeySet = new Set(nextMembers.map((m) => m.memberKey));
      const removedMemberKeys = prev.members
        .map((m) => m.memberKey)
        .filter((key) => !nextKeySet.has(key));
      const retiredMemberKeys = [...new Set([...prev.retiredMemberKeys, ...removedMemberKeys])];

      const check = validateTeamRoster({
        leadMemberKey: nextLead,
        members: this.toRuleMembers(nextMembers),
        retiredMemberKeys: prev.retiredMemberKeys,
      });
      if (!check.ok) throw Error(check.code);

      const allowedProjectKeys =
        input.allowedProjectKeys !== undefined
          ? this.assertProjectsTrusted(input.allowedProjectKeys)
          : [...prev.allowedProjectKeys];
      const removedProjectKeys = prev.allowedProjectKeys.filter(
        (key) => !allowedProjectKeys.includes(key),
      );

      const nextProfile: TeamProfile = {
        ...prev,
        name: input.name !== undefined ? input.name.trim() : prev.name,
        description:
          input.description !== undefined
            ? input.description.trim().slice(0, 1000)
            : prev.description,
        leadMemberKey: nextLead,
        members: nextMembers,
        retiredMemberKeys,
        allowedProjectKeys,
        defaultFormation: input.defaultFormation ?? prev.defaultFormation,
        defaultChatDispatchMode: input.defaultChatDispatchMode ?? prev.defaultChatDispatchMode,
        ...(input.triageModelProfileId === null
          ? { triageModelProfileId: undefined }
          : input.triageModelProfileId !== undefined
            ? { triageModelProfileId: input.triageModelProfileId }
            : prev.triageModelProfileId
              ? { triageModelProfileId: prev.triageModelProfileId }
              : {}),
        chatLimits: input.chatLimits ? normalizeLimits(input.chatLimits) : prev.chatLimits,
        ...(input.dailyBudget === null
          ? { dailyBudget: undefined }
          : input.dailyBudget !== undefined
            ? { dailyBudget: input.dailyBudget }
            : prev.dailyBudget
              ? { dailyBudget: prev.dailyBudget }
              : {}),
        revision: prev.revision + 1,
        updatedAt: now,
      };
      if (!nextProfile.name || nextProfile.name.length > 120) throw Error('TEAM_INVALID_NAME');
      tx.write(`${teamId}/profile.json`, JSON.stringify(nextProfile));
      if (input.charter !== undefined) tx.write(`${teamId}/CHARTER.md`, input.charter.trim());
      rebuildRegistry(tx);

      if (removedMemberKeys.length > 0 || removedProjectKeys.length > 0) {
        revocation = {
          teamId,
          revision: nextProfile.revision,
          reason: removedMemberKeys.length > 0 ? 'member_removed' : 'project_revoked',
          removedMemberKeys,
          removedProjectKeys,
        };
        tx.audit('host.teams', 'team.member_revoked', {
          teamId,
          revision: nextProfile.revision,
          decision: revocation.reason,
        });
      } else {
        tx.audit('host.teams', 'team.profile_changed', {
          teamId,
          revision: nextProfile.revision,
          decision: 'updated',
        });
      }
      return nextProfile;
    });

    if (revocation) this.emitRevocation(revocation);
    this.emitChange(updated.teamId, updated.revision);
    return updated;
  }

  setStatus(
    operationId: string,
    teamId: string,
    status: TeamStatus,
    expectedRevision: number,
  ): TeamProfile {
    assertTeamId(teamId);
    const now = this.deps.now?.() ?? Date.now();
    let revocation: TeamRevocationNotice | undefined;

    const updated = this.store.change(
      operationId,
      { op: 'setStatus', teamId, status, expectedRevision },
      (tx) => {
        const prev = loadTeam(tx, teamId);
        if (prev.status === 'archived') throw Error('TEAM_ARCHIVED');
        if (prev.revision !== expectedRevision) throw Error('TEAM_REVISION_CONFLICT');
        if (status === 'active') {
          this.assertProjectsTrusted(prev.allowedProjectKeys);
          const check = validateTeamRoster({
            leadMemberKey: prev.leadMemberKey,
            members: this.toRuleMembers(prev.members),
            retiredMemberKeys: prev.retiredMemberKeys,
          });
          if (!check.ok) throw Error(check.code);
        }
        const next: TeamProfile = {
          ...prev,
          status,
          revision: prev.revision + 1,
          updatedAt: now,
          ...(status === 'archived' ? { archivedAt: now } : {}),
        };
        tx.write(`${teamId}/profile.json`, JSON.stringify(next));
        rebuildRegistry(tx);
        if (status === 'paused' || status === 'archived') {
          revocation = {
            teamId,
            revision: next.revision,
            reason: status === 'paused' ? 'team_paused' : 'team_archived',
          };
          tx.audit('host.teams', 'team.member_revoked', {
            teamId,
            revision: next.revision,
            decision: revocation.reason,
          });
        } else {
          tx.audit('host.teams', 'team.profile_changed', {
            teamId,
            revision: next.revision,
            decision: 'resumed',
          });
        }
        return next;
      },
    );

    if (revocation) this.emitRevocation(revocation);
    this.emitChange(updated.teamId, updated.revision);
    return updated;
  }
}
