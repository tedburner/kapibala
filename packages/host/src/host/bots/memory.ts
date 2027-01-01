import { createHash, randomUUID } from 'node:crypto';
import { assertMemoryContentSafe, countMemoryLines, normalizeMemoryPath } from '@kiturone/kapibala';
import { MEMORY_MAX_BYTES, MEMORY_MAX_LINES } from '../memory/store.js';
import { loadBot } from './identity.js';
import { reserveInboxSlot } from './inbox.js';
import { type BotStore, type BotTransaction, botSegment } from './store.js';
import type { BotInboxEntry, BotMemoryProposal, BotProfile } from './types.js';

type Source = Pick<BotMemoryProposal, 'botId' | 'sourceSessionId' | 'sourceTriggerId'> & {
  projectKey: string;
};
type Proposal = BotMemoryProposal & { sequence?: number };
const hash = (text?: string) =>
  text === undefined ? null : createHash('sha256').update(text).digest('hex');
function safe(value: string) {
  if (
    !value.trim() ||
    countMemoryLines(value) > MEMORY_MAX_LINES ||
    Buffer.byteLength(value) > MEMORY_MAX_BYTES
  )
    throw Error('MEMORY_CONTENT_INVALID');
  assertMemoryContentSafe(value);
  return value;
}
function target(id: string, project?: string, file = 'MEMORY.md') {
  const name = botSegment(normalizeMemoryPath(file, 'MEMORY.md'));
  if (!project && name !== 'MEMORY.md') throw Error('MEMORY_PATH_INVALID');
  return project ? `${id}/memory/projects/${botSegment(project)}/${name}` : `${id}/memory/${name}`;
}
const projectOf = (p: Proposal) => (p.scope === 'bot_global' ? undefined : p.scope.projectKey);
const fileOf = (p: Proposal) => target(p.botId, projectOf(p), p.targetFile);
const proposals = (id: string) => `${id}/memory/proposals.json`;
const backup = (id: string, ref: string) => `${id}/memory/backups/${botSegment(ref)}.json`;

function load(tx: BotTransaction, id: string): Proposal[] {
  return JSON.parse(tx.read(proposals(id)) ?? '[]');
}
function inbox(tx: BotTransaction, id: string): BotInboxEntry[] {
  return JSON.parse(tx.read(`${id}/inbox.json`) ?? '[]');
}

/** 同一事务内记录摘要与代次，避免重启或多个读者重复计算手工修改。 */
function observe(
  tx: BotTransaction,
  p: BotProfile,
  file: string,
  content: string | undefined,
  force = false,
) {
  const key = `${p.botId}/memory/digests.json`;
  const digests: Record<string, string | null> = JSON.parse(tx.read(key) ?? '{}');
  const next = hash(content);
  if (!force && (digests[file] ?? null) === next) return;
  digests[file] = next;
  tx.write(key, JSON.stringify(digests));
  tx.write(`${p.botId}/profile.json`, JSON.stringify({ ...p, memoryEpoch: p.memoryEpoch + 1 }));
}

/** 每个实例使用宿主提供的项目授权，提议工具只提供正文与理由，授权和目标范围由调用端决定。 */
export class BotMemory {
  constructor(
    private readonly store: BotStore,
    private readonly trusted: (project: string) => boolean,
  ) {}
  private check(p: BotProfile, project?: string) {
    if (
      project !== undefined &&
      (!p.allowedProjectKeys.includes(project) || !this.trusted(project))
    )
      throw Error('BOT_PROJECT_DENIED');
  }
  read(id: string, project?: string, topic?: string) {
    return this.store.transact((tx) => {
      const p = loadBot(tx, id);
      this.check(p, project);
      const file = target(id, project, topic);
      const content = tx.read(file);
      observe(tx, p, file, content);
      return content ? safe(content) : '';
    });
  }
  list(id: string) {
    return this.store.transact((tx) => {
      const p = loadBot(tx, id);
      return load(tx, id).filter((item) => {
        const project = projectOf(item);
        return !project || (p.allowedProjectKeys.includes(project) && this.trusted(project));
      });
    });
  }

  /** 在任务租约事务中也可使用。提议基于当时的目标摘要，不允许模型声明已检查。 */
  propose(
    source: Source,
    input: { proposedMarkdown: string; rationale: string; targetFile?: string },
    owned?: BotTransaction,
  ) {
    const apply = (tx: BotTransaction) => {
      const id = source.botId;
      const p = loadBot(tx, id);
      this.check(p, source.projectKey);
      if (p.status !== 'active') throw Error('BOT_INACTIVE');
      const file = target(id, source.projectKey, input.targetFile);
      const data = load(tx, id);
      const entries = inbox(tx, id);
      reserveInboxSlot(entries);
      if (data.length >= 100) {
        const old = data.findIndex(
          (x) =>
            x.status === 'rejected' ||
            x.status === 'reverted' ||
            (x.status === 'applied' && !x.undoBackupRef),
        );
        if (old < 0) throw Error('BOT_PROPOSALS_FULL');
        data.splice(old, 1);
      }
      const proposalId = randomUUID();
      const before = tx.read(file);
      observe(tx, p, file, before);
      data.push({
        botId: id,
        proposalId,
        sourceSessionId: source.sourceSessionId,
        sourceTriggerId: source.sourceTriggerId,
        scope: { kind: 'project', projectKey: source.projectKey },
        targetFile: input.targetFile ?? 'MEMORY.md',
        baseDigest: hash(before),
        proposedMarkdown: safe(input.proposedMarkdown),
        rationale: safe(input.rationale),
        redactionChecked: true,
        status: 'pending',
        createdAt: Date.now(),
      });
      entries.push({ kind: 'memory_proposal', proposalId });
      tx.write(proposals(id), JSON.stringify(data));
      tx.write(`${id}/inbox.json`, JSON.stringify(entries));
      return proposalId;
    };
    return owned ? apply(owned) : this.store.transact(apply);
  }

  /** 本机审核在最终内容校验后再保存备份。备份淘汰顺序跟随实际采纳顺序。 */
  resolve(
    operationId: string,
    id: string,
    proposalId: string,
    decision: 'apply' | 'reject',
    edited?: string,
  ) {
    return this.store.change(
      operationId,
      { kind: 'resolve', id, proposalId, decision, edited },
      (tx) => {
        const profile = loadBot(tx, id);
        const data = load(tx, id);
        const i = data.findIndex((item) => item.proposalId === proposalId);
        const item = data[i];
        if (!item || item.status !== 'pending') throw Error('MEMORY_NOT_PENDING');
        this.check(profile, projectOf(item));
        const resolvedAt = Date.now();
        if (decision === 'reject') data[i] = { ...item, status: 'rejected', resolvedAt };
        else {
          if (decision !== 'apply' || profile.status === 'archived')
            throw Error('MEMORY_WRITE_FORBIDDEN');
          const file = fileOf(item);
          const before = tx.read(file);
          if (hash(before) !== item.baseDigest) throw Error('MEMORY_CONFLICT_MODIFIED');
          const content = safe(edited ?? item.proposedMarkdown);
          const active = data
            .filter((x) => x.status === 'applied' && x.undoBackupRef)
            .sort((a, b) => a.sequence! - b.sequence!);
          if (active.length >= 20) {
            const oldest = active[0]!;
            tx.write(backup(id, oldest.undoBackupRef!), undefined);
            data[data.indexOf(oldest)] = { ...oldest, undoBackupRef: undefined };
          }
          const ref = randomUUID();
          tx.write(backup(id, ref), JSON.stringify({ before }));
          tx.write(file, content);
          observe(tx, profile, file, content, true);
          data[i] = {
            ...item,
            proposedMarkdown: content,
            status: 'applied',
            appliedDigest: hash(content)!,
            undoBackupRef: ref,
            resolvedAt,
            sequence: profile.memoryEpoch + 1,
          };
        }
        tx.write(proposals(id), JSON.stringify(data));
        tx.write(
          `${id}/inbox.json`,
          JSON.stringify(
            inbox(tx, id).filter(
              (x) => x.kind !== 'memory_proposal' || x.proposalId !== proposalId,
            ),
          ),
        );
        return proposalId;
      },
    );
  }

  /** 只撤销同一切片目标的栈顶，手工编辑及备份丢失时均保留磁盘现状。 */
  revert(operationId: string, id: string, proposalId: string) {
    return this.store.change(operationId, { kind: 'revert', id, proposalId }, (tx) => {
      const p = loadBot(tx, id);
      const data = load(tx, id);
      const i = data.findIndex((x) => x.proposalId === proposalId);
      const item = data[i];
      if (!item || item.status !== 'applied') throw Error('MEMORY_NOT_APPLIED');
      this.check(p, projectOf(item));
      const file = fileOf(item);
      if (
        data.some(
          (other) =>
            other.status === 'applied' &&
            fileOf(other) === file &&
            other.sequence! > item.sequence!,
        )
      )
        throw Error('MEMORY_NOT_LATEST');
      if (hash(tx.read(file)) !== item.appliedDigest) throw Error('MEMORY_CONFLICT_MODIFIED');
      const saved = item.undoBackupRef && tx.read(backup(id, item.undoBackupRef));
      if (!saved) throw Error('MEMORY_BACKUP_EVICTED');
      const { before } = JSON.parse(saved);
      if (hash(before) !== item.baseDigest) throw Error('MEMORY_BACKUP_INVALID');
      tx.write(file, before);
      tx.write(backup(id, item.undoBackupRef!), undefined);
      observe(tx, p, file, before, true);
      data[i] = { ...item, status: 'reverted', undoBackupRef: undefined, resolvedAt: Date.now() };
      tx.write(proposals(id), JSON.stringify(data));
      return proposalId;
    });
  }
}
