import { createHash, randomUUID } from 'node:crypto';
import { assertMemoryContentSafe, countMemoryLines, normalizeMemoryPath } from '@kiturone/kapibala';
import { MEMORY_MAX_BYTES, MEMORY_MAX_LINES } from '../memory/store.js';
import { redactCommonSecrets } from '../redaction.js';
import { loadTeam } from './profiles.js';
import {
  type TeamStore,
  type TeamTransaction,
  assertTeamId,
  assertThreadId,
  parseJsonlWithTailRepair,
  teamSegment,
} from './store.js';
import type { TeamChatTurnRecord, TeamMemoryProposal, TeamProfile, TeamThread } from './types.js';

const sha256 = (value?: string) =>
  value === undefined ? null : createHash('sha256').update(value).digest('hex');

const MAX_PROPOSALS = 100;
const MAX_BACKUPS = 20;

function assertSafeMarkdown(value: string): string {
  if (
    !value.trim() ||
    countMemoryLines(value) > MEMORY_MAX_LINES ||
    Buffer.byteLength(value, 'utf8') > MEMORY_MAX_BYTES
  ) {
    throw Error('MEMORY_CONTENT_INVALID');
  }
  // 先由 Core 检测并拒绝明文凭据，再用宿主脱敏二次核验确保零密文残留
  assertMemoryContentSafe(value);
  const redacted = redactCommonSecrets(value);
  if (redacted !== value) throw Error('MEMORY_CONTENT_SECRET_DETECTED');
  return value;
}

function resolveMemoryKey(
  teamId: string,
  scope: TeamMemoryProposal['scope'],
  file = 'MEMORY.md',
): string {
  const id = assertTeamId(teamId);
  const name = teamSegment(normalizeMemoryPath(file, 'MEMORY.md'));
  if (scope === 'team_global') {
    if (name !== 'MEMORY.md') throw Error('MEMORY_PATH_INVALID');
    return `${id}/memory/global/MEMORY.md`;
  }
  return `${id}/memory/projects/${teamSegment(scope.projectKey)}/${name}`;
}

function proposalsKey(teamId: string): string {
  return `${assertTeamId(teamId)}/memory/proposals.json`;
}

function backupKey(teamId: string, ref: string): string {
  return `${assertTeamId(teamId)}/memory/backups/${teamSegment(ref)}.json`;
}

function observeDigest(
  tx: TeamTransaction,
  team: TeamProfile,
  fileKey: string,
  content: string | undefined,
  forceIncrement = false,
): TeamProfile {
  const digestFile = `${team.teamId}/memory/digests.json`;
  const digests: Record<string, string | null> = JSON.parse(tx.read(digestFile) ?? '{}');
  const next = sha256(content);
  if (!forceIncrement && (digests[fileKey] ?? null) === next) return team;
  digests[fileKey] = next;
  tx.write(digestFile, JSON.stringify(digests));
  const updated: TeamProfile = { ...team, memoryEpoch: team.memoryEpoch + 1 };
  tx.write(`${team.teamId}/profile.json`, JSON.stringify(updated));
  return updated;
}

/**
 * 团队共享知识服务：
 * - 按 `global` 与 `projects/<projectKey>` 严格隔离，杜绝跨项目串扰；
 * - 禁止模型直写，仅允许提交提议并由本机人工审核（项目来源默认限原项目，升级全局须显式确认）；
 * - 完整支持 `baseDigest` 冲突检查、`appliedDigest` 校验、20 份备份与 LIFO 单步撤销。
 */
export class TeamMemoryService {
  constructor(
    private readonly store: TeamStore,
    private readonly isProjectTrusted: (projectKey: string) => boolean,
    private readonly now: () => number = () => Date.now(),
    private readonly isBotActive: (botId: string) => boolean = () => true,
  ) {}

  private assertProjectAllowed(team: TeamProfile, projectKey?: string): void {
    if (projectKey === undefined) return;
    if (!team.allowedProjectKeys.includes(projectKey) || !this.isProjectTrusted(projectKey)) {
      throw Error('TEAM_PROJECT_DENIED');
    }
  }

  /** 读取团队全局或指定项目的共享知识（同时感知外部手工修改并推进 memoryEpoch）。 */
  read(teamId: string, scope: TeamMemoryProposal['scope'], topic?: string): string {
    return this.store.transact((tx) => {
      const team = loadTeam(tx, teamId);
      if (team.status === 'archived') throw Error('TEAM_ARCHIVED');
      if (scope !== 'team_global') this.assertProjectAllowed(team, scope.projectKey);
      const key = resolveMemoryKey(teamId, scope, topic);
      const content = tx.read(key);
      observeDigest(tx, team, key, content);
      return content ? assertSafeMarkdown(content) : '';
    });
  }

  /** 列出当前可访问范围内的团队知识提议。 */
  listProposals(teamId: string, visibleProjectKeys?: ReadonlySet<string>): TeamMemoryProposal[] {
    return this.store.transact((tx) => {
      const team = loadTeam(tx, teamId);
      const list: TeamMemoryProposal[] = JSON.parse(tx.read(proposalsKey(teamId)) ?? '[]');
      return list.filter((item) => {
        if (item.scope === 'team_global') return true;
        const pk = item.scope.projectKey;
        if (!team.allowedProjectKeys.includes(pk) || !this.isProjectTrusted(pk)) return false;
        return visibleProjectKeys ? visibleProjectKeys.has(pk) : true;
      });
    });
  }

  /** 提交团队共享知识提议（来源项目由宿主强绑定，模型不可篡改）。 */
  propose(input: {
    readonly teamId: string;
    readonly originProjectKey?: string;
    readonly sourceThreadId: string;
    readonly sourceTurnId: string;
    readonly proposerMemberKey: string;
    readonly proposedMarkdown: string;
    readonly rationale: string;
    readonly targetFile?: string;
  }): TeamMemoryProposal {
    const markdown = assertSafeMarkdown(input.proposedMarkdown);
    const rationale = input.rationale.trim().slice(0, 500);
    if (!rationale) throw Error('MEMORY_RATIONALE_REQUIRED');

    return this.store.transact((tx) => {
      const team = loadTeam(tx, input.teamId);
      if (team.status !== 'active') throw Error('TEAM_INACTIVE');
      const member = team.members.find((m) => m.memberKey === input.proposerMemberKey);
      if (!member || (member.kind === 'bot' && !this.isBotActive(member.botId))) {
        throw Error('TEAM_MEMBER_REVOKED');
      }
      // 强制从持久化房间与回合校验真实来源，防止调用方伪造 originProjectKey 或失效回合注入知识
      const tid = assertThreadId(input.sourceThreadId);
      const threadRaw = tx.read(`${team.teamId}/threads/${tid}/meta.json`);
      if (!threadRaw) throw Error('TEAM_THREAD_NOT_FOUND');
      const thread = JSON.parse(threadRaw) as TeamThread;
      const turns = parseJsonlWithTailRepair<TeamChatTurnRecord>(
        tx.read(`${team.teamId}/threads/${tid}/turns.jsonl`),
      ).records;
      const turn = turns.find((t) => t.turnId === input.sourceTurnId);
      if (
        !turn ||
        turn.memberKey !== input.proposerMemberKey ||
        (turn.status !== 'running' && turn.status !== 'succeeded') ||
        turn.teamRevision !== team.revision ||
        thread.stoppedThroughSequence >= turn.rootSequence ||
        (member.kind === 'bot' && turn.botId !== member.botId)
      ) {
        throw Error('TEAM_TURN_SOURCE_MISMATCH');
      }
      if (input.originProjectKey !== undefined && input.originProjectKey !== thread.projectKey) {
        throw Error('TEAM_PROJECT_MISMATCH');
      }
      const originProjectKey = thread.projectKey;
      this.assertProjectAllowed(team, originProjectKey);

      const scope: TeamMemoryProposal['scope'] = originProjectKey
        ? { kind: 'project', projectKey: originProjectKey }
        : 'team_global';
      const targetFile = normalizeMemoryPath(input.targetFile ?? 'MEMORY.md', 'MEMORY.md');
      const fileKey = resolveMemoryKey(input.teamId, scope, targetFile);
      const before = tx.read(fileKey);
      observeDigest(tx, team, fileKey, before);

      const list: TeamMemoryProposal[] = JSON.parse(tx.read(proposalsKey(input.teamId)) ?? '[]');
      if (list.length >= MAX_PROPOSALS) {
        const evictIdx = list.findIndex(
          (p) =>
            p.status === 'rejected' ||
            p.status === 'reverted' ||
            (p.status === 'applied' && !p.undoBackupRef),
        );
        if (evictIdx < 0) throw Error('TEAM_PROPOSALS_FULL');
        list.splice(evictIdx, 1);
      }

      const proposal: TeamMemoryProposal = {
        proposalId: `tmp_${randomUUID()}`,
        teamId: input.teamId,
        scope,
        ...(originProjectKey ? { originProjectKey } : {}),
        sourceThreadId: input.sourceThreadId,
        sourceTurnId: input.sourceTurnId,
        proposerMemberKey: input.proposerMemberKey,
        targetFile,
        baseDigest: sha256(before),
        proposedMarkdown: markdown,
        rationale,
        redactionChecked: true,
        status: 'pending',
        createdAt: this.now(),
      };
      list.push(proposal);
      tx.write(proposalsKey(input.teamId), JSON.stringify(list));
      tx.audit('host.teams', 'team.memory_changed', {
        teamId: input.teamId,
        memberHash: this.store.memberHash(input.teamId, input.proposerMemberKey),
        decision: 'proposed',
      });
      return proposal;
    });
  }

  /** 本机人工审核提议（采纳或拒绝）；将项目来源提升至全局须显式 `promoteToGlobal: true`。 */
  resolve(
    operationId: string,
    input: {
      readonly teamId: string;
      readonly proposalId: string;
      readonly action: 'apply' | 'reject';
      readonly editedMarkdown?: string;
      readonly promoteToGlobal?: boolean;
      /** 提升为团队全局知识时必须提供用户审核时看到的全局文件摘要，变更则拒绝覆盖。 */
      readonly expectedGlobalDigest?: string | null;
    },
  ): TeamMemoryProposal {
    return this.store.change(operationId, { op: 'resolveMemory', ...input }, (tx) => {
      const team = loadTeam(tx, input.teamId);
      if (team.status !== 'active') throw Error('TEAM_INACTIVE');
      const list: TeamMemoryProposal[] = JSON.parse(tx.read(proposalsKey(input.teamId)) ?? '[]');
      const idx = list.findIndex((p) => p.proposalId === input.proposalId);
      if (idx < 0) throw Error('TEAM_PROPOSAL_NOT_FOUND');
      const item = list[idx]!;
      if (item.status !== 'pending') throw Error('TEAM_PROPOSAL_NOT_PENDING');
      if (item.originProjectKey) this.assertProjectAllowed(team, item.originProjectKey);

      const resolvedAt = this.now();
      if (input.action === 'reject') {
        const next: TeamMemoryProposal = { ...item, status: 'rejected', resolvedAt };
        list[idx] = next;
        tx.write(proposalsKey(input.teamId), JSON.stringify(list));
        return next;
      }

      const targetScope: TeamMemoryProposal['scope'] = input.promoteToGlobal
        ? 'team_global'
        : item.scope;
      if (targetScope !== 'team_global') this.assertProjectAllowed(team, targetScope.projectKey);
      const targetFile = targetScope === 'team_global' ? 'MEMORY.md' : item.targetFile;
      const fileKey = resolveMemoryKey(input.teamId, targetScope, targetFile);
      const finalMarkdown = assertSafeMarkdown(input.editedMarkdown ?? item.proposedMarkdown);

      const current = tx.read(fileKey);
      const currentDigest = sha256(current);
      if (input.promoteToGlobal) {
        if (input.expectedGlobalDigest === undefined) throw Error('MEMORY_GLOBAL_DIGEST_REQUIRED');
        if (currentDigest !== input.expectedGlobalDigest) throw Error('MEMORY_CONFLICT_MODIFIED');
      } else if (currentDigest !== item.baseDigest) {
        throw Error('MEMORY_CONFLICT_MODIFIED');
      }

      // 写入备份并维护最近 20 份淘汰上限
      const backupRef = `bak_${randomUUID()}`;
      tx.write(
        backupKey(input.teamId, backupRef),
        JSON.stringify({
          existed: current !== undefined,
          content: current ?? null,
          digest: currentDigest,
        }),
      );
      const backupOrderKey = `${input.teamId}/memory/backups/index.json`;
      const backupRefs: string[] = JSON.parse(tx.read(backupOrderKey) ?? '[]');
      backupRefs.push(backupRef);
      while (backupRefs.length > MAX_BACKUPS) {
        const evicted = backupRefs.shift()!;
        tx.write(backupKey(input.teamId, evicted), undefined);
        for (let i = 0; i < list.length; i++) {
          if (list[i]!.undoBackupRef === evicted) {
            list[i] = { ...list[i]!, undoBackupRef: undefined };
          }
        }
      }
      tx.write(backupOrderKey, JSON.stringify(backupRefs));

      // 落盘目标文件并推进 memoryEpoch
      tx.write(fileKey, finalMarkdown);
      const updatedTeam = observeDigest(tx, team, fileKey, finalMarkdown, true);
      const nextSeq = list.reduce((max, p) => Math.max(max, p.sequence ?? 0), 0) + 1;
      const next: TeamMemoryProposal = {
        ...item,
        scope: targetScope,
        targetFile,
        proposedMarkdown: finalMarkdown,
        status: 'applied',
        appliedDigest: sha256(finalMarkdown)!,
        undoBackupRef: backupRef,
        sequence: nextSeq,
        resolvedAt,
      };
      list[idx] = next;
      tx.write(proposalsKey(input.teamId), JSON.stringify(list));
      tx.audit('host.teams', 'team.memory_changed', {
        teamId: input.teamId,
        memoryEpoch: updatedTeam.memoryEpoch,
        decision: 'applied',
      });
      return next;
    });
  }

  /** LIFO 单步撤销：仅允许撤销同一目标文件最近一次未撤销的采纳，且目标文件未被手工修改。 */
  revert(operationId: string, teamId: string, proposalId: string): TeamMemoryProposal {
    return this.store.change(operationId, { op: 'revertMemory', teamId, proposalId }, (tx) => {
      const team = loadTeam(tx, teamId);
      if (team.status !== 'active') throw Error('TEAM_INACTIVE');
      const list: TeamMemoryProposal[] = JSON.parse(tx.read(proposalsKey(teamId)) ?? '[]');
      const idx = list.findIndex((p) => p.proposalId === proposalId);
      if (idx < 0) throw Error('TEAM_PROPOSAL_NOT_FOUND');
      const item = list[idx]!;
      if (item.status !== 'applied') throw Error('TEAM_PROPOSAL_NOT_APPLIED');
      if (item.scope !== 'team_global') this.assertProjectAllowed(team, item.scope.projectKey);

      const fileKey = resolveMemoryKey(teamId, item.scope, item.targetFile);
      // 检查是否为同目标文件的 LIFO 栈顶
      const newerApplied = list.some(
        (other) =>
          other.status === 'applied' &&
          resolveMemoryKey(teamId, other.scope, other.targetFile) === fileKey &&
          (other.sequence ?? 0) > (item.sequence ?? 0),
      );
      if (newerApplied) throw Error('MEMORY_REVERT_NOT_LATEST');

      const current = tx.read(fileKey);
      if (sha256(current) !== item.appliedDigest) throw Error('MEMORY_CONFLICT_MODIFIED');
      if (!item.undoBackupRef) throw Error('MEMORY_BACKUP_EVICTED');
      const bakRaw = tx.read(backupKey(teamId, item.undoBackupRef));
      if (!bakRaw) throw Error('MEMORY_BACKUP_EVICTED');
      const bak = JSON.parse(bakRaw) as { existed: boolean; content: string | null };

      const restored = bak.existed ? (bak.content ?? '') : undefined;
      tx.write(fileKey, restored);
      const updatedTeam = observeDigest(tx, team, fileKey, restored, true);

      const next: TeamMemoryProposal = {
        ...item,
        status: 'reverted',
        undoBackupRef: undefined,
        resolvedAt: this.now(),
      };
      list[idx] = next;
      tx.write(proposalsKey(teamId), JSON.stringify(list));
      tx.audit('host.teams', 'team.memory_changed', {
        teamId,
        memoryEpoch: updatedTeam.memoryEpoch,
        decision: 'reverted',
      });
      return next;
    });
  }
}
