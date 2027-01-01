import { createHash } from 'node:crypto';
import type { SubagentRunnerContext } from '@kiturone/kapibala';
import { loadBot } from './identity.js';
import type { BotStore } from './store.js';
import type { BotProfile, MemberSource } from './types.js';

/** 冻结的选定记忆片段引用（不含全文，正文按摘要受控落盘于受管 snapshots 目录）。 */
export interface FrozenBotMemoryRef {
  readonly refId: string;
  readonly scope: 'bot_global' | { readonly kind: 'project'; readonly projectKey: string };
  readonly memoryEpoch: number;
  readonly contentDigest: string;
}

/** 冻结的 Swarm Bot 成员不可变快照。 */
export interface FrozenBotMemberSnapshot {
  readonly memberId: string;
  readonly botId: string;
  readonly profileRevision: number;
  readonly soulDigest: string;
  readonly agentDigest: string;
  readonly policyDigest: string;
  readonly modelDigest: string;
  readonly memoryRefs: readonly FrozenBotMemoryRef[];
  readonly snapshotDigest: string;
}

/** 工作项角色声明，用于阻止同一 Bot 既做写者又做独立验证者。 */
export interface SwarmRoleAssignment {
  readonly workItemId: string;
  readonly writerMemberId: string;
  readonly verifierMemberId?: string;
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function policyDigest(p: BotProfile): string {
  return sha256(
    JSON.stringify({
      maxMode: p.maxMode,
      allowedTools: p.allowedTools ?? [],
      deniedTools: p.deniedTools ?? [],
      skillIds: p.skillIds,
    }),
  );
}

function modelDigest(p: BotProfile): string {
  return sha256(
    JSON.stringify({
      modelProfileId: p.modelProfileId ?? '',
      effort: p.effort ?? '',
    }),
  );
}

/**
 * Swarm Bot 成员来源冻结与重启/返工复核服务。
 *
 * 关键不变量：
 * 1. 同一 `botId` 绝不能在同一工作项中同时担任写者与独立验证者；
 * 2. 冻结快照仅包含内容摘要与显式选取的记忆引用，不把凭据或整库记忆写入计划；
 * 3. 重启、唤醒或返工时重检当前授权与快照完整性：配置放宽不自动扩权，撤权或损坏立即阻断。
 */
export class BotSwarmSnapshots {
  constructor(
    private readonly store: BotStore,
    private readonly trusted: (projectKey: string) => boolean,
  ) {}

  /** 为冻结计划解析并落盘全部 Bot 成员的不可变快照。 */
  freeze(options: {
    readonly projectKey: string;
    readonly memberSources: Readonly<Record<string, MemberSource>>;
    readonly assignments?: readonly SwarmRoleAssignment[];
  }): Readonly<Record<string, FrozenBotMemberSnapshot>> {
    const { projectKey, memberSources, assignments = [] } = options;
    if (!this.trusted(projectKey)) throw Error('BOT_PROJECT_DENIED');

    // 校验同一工作项的写者与独立验证者不能指向同一 botId
    for (const a of assignments) {
      if (!a.verifierMemberId) continue;
      const writer = memberSources[a.writerMemberId];
      const verifier = memberSources[a.verifierMemberId];
      if (!writer || !verifier) throw Error('SWARM_MEMBER_MISSING');
      if (writer.kind === 'bot' && verifier.kind === 'bot' && writer.botId === verifier.botId) {
        throw Error('SWARM_BOT_SELF_VERIFICATION');
      }
    }

    return this.store.transact((tx) => {
      const frozen: Record<string, FrozenBotMemberSnapshot> = {};
      for (const [memberId, source] of Object.entries(memberSources)) {
        if (!memberId.trim()) throw Error('SWARM_MEMBER_INVALID');
        if (source.kind !== 'bot') continue;

        const bot = loadBot(tx, source.botId);
        if (bot.status !== 'active') throw Error('BOT_NOT_ACTIVE');
        if (bot.profileRevision !== source.profileRevision) throw Error('BOT_REVISION_CONFLICT');
        if (!bot.allowedProjectKeys.includes(projectKey)) throw Error('BOT_PROJECT_DENIED');

        const soul = tx.read(`${bot.botId}/SOUL.md`) ?? '';
        const memoryRefs: FrozenBotMemoryRef[] = [];
        for (const refId of source.memoryRefIds ?? []) {
          const isGlobal = refId === 'global:MEMORY.md';
          const isProject = refId === `project:${projectKey}:MEMORY.md`;
          if (!isGlobal && !isProject) throw Error('BOT_MEMORY_REF_DENIED');
          const relPath = isGlobal
            ? `${bot.botId}/memory/MEMORY.md`
            : `${bot.botId}/memory/projects/${projectKey}/MEMORY.md`;
          const markdown = tx.read(relPath);
          if (markdown === undefined) throw Error('BOT_MEMORY_REF_MISSING');
          memoryRefs.push({
            refId,
            scope: isGlobal ? 'bot_global' : { kind: 'project', projectKey },
            memoryEpoch: bot.memoryEpoch,
            contentDigest: sha256(markdown),
          });
        }

        const core = {
          memberId,
          botId: bot.botId,
          profileRevision: bot.profileRevision,
          soulDigest: sha256(soul),
          agentDigest: bot.baseAgentDigest ?? '',
          policyDigest: policyDigest(bot),
          modelDigest: modelDigest(bot),
          memoryRefs,
        };
        const snapshotDigest = sha256(JSON.stringify(core));
        const snapshot: FrozenBotMemberSnapshot = { ...core, snapshotDigest };
        tx.write(
          `${bot.botId}/snapshots/${snapshotDigest.slice(0, 16)}.json`,
          `${JSON.stringify(snapshot, null, 2)}\n`,
        );
        frozen[memberId] = snapshot;
      }
      return frozen;
    });
  }

  /** 重启、唤醒或返工前复核冻结快照完整性与当前授权状态；撤权或损坏立即抛错阻断。 */
  verify(projectKey: string, snapshot: FrozenBotMemberSnapshot): void {
    if (!this.trusted(projectKey)) throw Error('BOT_PROJECT_DENIED');
    const { snapshotDigest, ...core } = snapshot;
    if (sha256(JSON.stringify(core)) !== snapshotDigest) {
      throw Error('BOT_SNAPSHOT_CORRUPTED');
    }
    this.store.transact((tx) => {
      const stored = tx.read(`${snapshot.botId}/snapshots/${snapshotDigest.slice(0, 16)}.json`);
      if (!stored) throw Error('BOT_SNAPSHOT_CORRUPTED');
      let parsed: FrozenBotMemberSnapshot;
      try {
        parsed = JSON.parse(stored) as FrozenBotMemberSnapshot;
      } catch {
        throw Error('BOT_SNAPSHOT_CORRUPTED');
      }
      if (parsed.snapshotDigest !== snapshotDigest) throw Error('BOT_SNAPSHOT_CORRUPTED');

      const bot = loadBot(tx, snapshot.botId);
      if (bot.status !== 'active' || !bot.allowedProjectKeys.includes(projectKey)) {
        throw Error('BOT_SNAPSHOT_REVOKED');
      }
      // 收紧配置（如降级 maxMode 或新增 deniedTools）时，若摘要不匹配则阻断继续沿用旧宽授权
      if (policyDigest(bot) !== snapshot.policyDigest) {
        throw Error('BOT_SNAPSHOT_REVOKED');
      }
      // 校验冻结的记忆引用仍存在且未被撤销
      for (const ref of snapshot.memoryRefs) {
        const relPath =
          ref.scope === 'bot_global'
            ? `${bot.botId}/memory/MEMORY.md`
            : `${bot.botId}/memory/projects/${ref.scope.projectKey}/MEMORY.md`;
        if (ref.scope !== 'bot_global' && ref.scope.projectKey !== projectKey) {
          throw Error('BOT_SNAPSHOT_REVOKED');
        }
        const current = tx.read(relPath);
        if (current === undefined || sha256(current) !== ref.contentDigest) {
          throw Error('BOT_SNAPSHOT_REVOKED');
        }
      }
    });
  }
}

type ProviderGuard = NonNullable<SubagentRunnerContext['guardProvider']>;

/**
 * 组合 Swarm 运行预算守卫与 Bot 日预算守卫：
 * 外层 Swarm 守卫包住内层 Bot 守卫，必须双账本同时放行才会发出真实 Provider 请求；
 * 内层拒绝时异常向外传播，由外层守卫自动释放已预留额度，避免重复扣费或超预算外发。
 */
export function combineBudgetGuards(
  swarmGuard: ProviderGuard | undefined,
  botGuard: ProviderGuard | undefined,
): ProviderGuard | undefined {
  if (!swarmGuard) return botGuard;
  if (!botGuard) return swarmGuard;
  return (profile, provider) => swarmGuard(profile, botGuard(profile, provider));
}
