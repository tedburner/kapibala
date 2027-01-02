import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EventLogger } from '@kiturone/kapibala';
import { withFileLockSync, writeTextFileAtomic } from '../resource/file-lock.js';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const hashOrNull = (value?: string) => (value === undefined ? null : sha256(value));

/** 单段受管文件名，拒绝 Windows 保留设备名、尾点、路径穿越与备用数据流。 */
export function teamSegment(name: string): string {
  if (
    !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(name) ||
    name.endsWith('.') ||
    /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(name)
  ) {
    throw Error('TEAM_PATH_DENIED');
  }
  return name;
}

/** 校验 teamId 格式（`team_<uuid>`）。 */
export function assertTeamId(id: string): string {
  if (!/^team_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) {
    throw Error('TEAM_ID_INVALID');
  }
  return id;
}

/** 校验 threadId 格式（`tth_<uuid>`）。 */
export function assertThreadId(id: string): string {
  if (!/^tth_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) {
    throw Error('TEAM_THREAD_ID_INVALID');
  }
  return id;
}

/** 逐段验证物理目录与硬链接数，防止符号链接逃逸出 ~/.kapibala/teams 私有根。 */
function checkedPath(root: string, key: string, isDir = false): string {
  let current = root;
  const parts = key.split('/');
  for (const [index, part] of parts.entries()) {
    current = path.join(
      current,
      isDir && index === 0 && part === '.kapibala' ? part : teamSegment(part),
    );
    const directory = isDir || index < parts.length - 1;
    if (directory && !fs.existsSync(current)) fs.mkdirSync(current, { mode: 0o700 });
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (
      stat &&
      (stat.isSymbolicLink() ||
        fs.realpathSync.native(current) !== current ||
        (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1))
    ) {
      throw Error('TEAM_PATH_DENIED');
    }
  }
  return current;
}

function readUtf8(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/**
 * 解析 JSONL 文本，仅容忍尾部无换行符的残缺半行并裁剪修复；
 * 中段损坏抛出 `TEAM_JSONL_CORRUPT` 阻止盲目覆盖。
 */
export function parseJsonlWithTailRepair<T>(raw: string | undefined): {
  readonly records: T[];
  readonly repairedRaw?: string;
} {
  if (!raw) return { records: [] };
  const endsWithNewline = raw.endsWith('\n');
  const lines = raw.split('\n');
  if (endsWithNewline) lines.pop();

  const records: T[] = [];
  const validLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    try {
      records.push(JSON.parse(line) as T);
      validLines.push(line);
    } catch {
      const isLastPartial = i === lines.length - 1 && !endsWithNewline;
      if (isLastPartial) {
        return {
          records,
          repairedRaw: validLines.length > 0 ? `${validLines.join('\n')}\n` : '',
        };
      }
      throw Error('TEAM_JSONL_CORRUPT');
    }
  }
  return { records };
}

/** 锁内同步事务视图；事务内禁止等待模型、网络或异步取消。 */
export interface TeamTransaction {
  identities(): string[];
  threadIdentities(teamId: string): string[];
  read(key: string): string | undefined;
  write(key: string, value: string | undefined): void;
  /** 延迟审计：仅在事务原子提交成功后投递，避免未生效变更发出虚假审计。 */
  audit(
    domain: 'host.teams' | 'host.teams.chat',
    event:
      | 'team.profile_changed'
      | 'team.member_revoked'
      | 'team.memory_changed'
      | 'team.budget_changed'
      | 'team.chat_posted'
      | 'team.chat_routed'
      | 'team.chat_stopped'
      | 'team.chat_retried',
    fields: Record<string, unknown>,
  ): void;
}

type Change = { key: string; before: string | null; after: string | null; data?: string };
type Intent = { stage: string; checksum: string; receipt?: string; request?: string };

/**
 * 固定团队跨进程事务存储（~/.kapibala/teams/）。
 * 沿用意图日志 + 暂存 + 原子替换模型，崩溃后自动重放未提交意图，零 SQLite 强依赖。
 */
export class TeamStore {
  private readonly root: string;
  private readonly journal: string;

  constructor(
    homeDirectory: string,
    private readonly options: { afterWrite?(): void; logger?: EventLogger } = {},
  ) {
    this.root = checkedPath(fs.realpathSync.native(homeDirectory), '.kapibala/teams', true);
    this.journal = checkedPath(this.root, 'operations.jsonl');
  }

  /** 对只读键先执行崩溃恢复再读取。 */
  read(key: string): string | undefined {
    return this.transact((tx) => tx.read(key));
  }

  /** 外部幂等写操作：按 operationId 保留请求摘要与回执，异参返回 OPERATION_CONFLICT。 */
  change<T>(operationId: string, request: unknown, fn: (tx: TeamTransaction) => T): T {
    return this.changeWithStatus(operationId, request, fn).result;
  }

  /** 外部幂等写操作并明确区分首次执行与回执重放（防并发重放重复触发锁外 Triage 路由）。 */
  changeWithStatus<T>(
    operationId: string,
    request: unknown,
    fn: (tx: TeamTransaction) => T,
  ): { readonly result: T; readonly replayed: boolean } {
    if (!operationId || operationId.length > 256) throw Error('INVALID_OPERATION_ID');
    return this.lockedWithStatus(fn, {
      receipt: sha256(operationId),
      request: sha256(JSON.stringify(request)),
    });
  }

  /** 内部短事务更新（无外部回执）。 */
  transact<T>(fn: (tx: TeamTransaction) => T): T {
    return this.lockedWithStatus(fn).result;
  }

  /** 生成匿名成员摘要，避免日志泄露用户输入 handle。 */
  memberHash(teamId: string, memberKey: string): string {
    return sha256(`${teamId}:${memberKey}`).slice(0, 12);
  }

  /** 审计日志快捷入口：使用字面量事件名调用 recordAudit，供静态可观测性门禁校验。 */
  audit(
    domain: 'host.teams' | 'host.teams.chat',
    event:
      | 'team.profile_changed'
      | 'team.member_revoked'
      | 'team.memory_changed'
      | 'team.budget_changed'
      | 'team.chat_posted'
      | 'team.chat_routed'
      | 'team.chat_stopped'
      | 'team.chat_retried',
    fields: Record<string, unknown>,
  ): void {
    const logger = this.options.logger;
    if (!logger) return;
    const base = { level: 'info' as const, domain, sessionId: 'teams', fields };
    switch (event) {
      case 'team.profile_changed':
        void logger.recordAudit({ ...base, event: 'team.profile_changed' })?.catch(() => {});
        return;
      case 'team.member_revoked':
        void logger.recordAudit({ ...base, event: 'team.member_revoked' })?.catch(() => {});
        return;
      case 'team.memory_changed':
        void logger.recordAudit({ ...base, event: 'team.memory_changed' })?.catch(() => {});
        return;
      case 'team.budget_changed':
        void logger.recordAudit({ ...base, event: 'team.budget_changed' })?.catch(() => {});
        return;
      case 'team.chat_posted':
        void logger.recordAudit({ ...base, event: 'team.chat_posted' })?.catch(() => {});
        return;
      case 'team.chat_routed':
        void logger.recordAudit({ ...base, event: 'team.chat_routed' })?.catch(() => {});
        return;
      case 'team.chat_stopped':
        void logger.recordAudit({ ...base, event: 'team.chat_stopped' })?.catch(() => {});
        return;
      case 'team.chat_retried':
        void logger.recordAudit({ ...base, event: 'team.chat_retried' })?.catch(() => {});
        return;
    }
  }

  private target(key: string): string {
    if (/^(operations\.jsonl(?:\.lock)?|staging|receipts)(\/|$)/i.test(key)) {
      throw Error('TEAM_PATH_DENIED');
    }
    return checkedPath(this.root, key);
  }

  private lockedWithStatus<T>(
    fn: (tx: TeamTransaction) => T,
    identity?: { receipt: string; request: string },
  ): { readonly result: T; readonly replayed: boolean } {
    return withFileLockSync(this.journal, () => {
      const pending = readUtf8(this.journal);
      if (pending) this.apply(JSON.parse(pending) as Intent);
      if (identity) {
        const saved = readUtf8(checkedPath(this.root, `receipts/${identity.receipt}.json`));
        if (saved) {
          const previous = JSON.parse(saved) as { request: string; result: T };
          if (previous.request !== identity.request) throw Error('OPERATION_CONFLICT');
          return { result: previous.result, replayed: true };
        }
      }

      const reads = new Map<string, string | undefined>();
      const writes = new Map<string, string | undefined>();
      const pendingAudits: Array<{
        domain: 'host.teams' | 'host.teams.chat';
        event: Parameters<TeamStore['audit']>[1];
        fields: Record<string, unknown>;
      }> = [];
      const read = (key: string) => {
        if (writes.has(key)) return writes.get(key);
        if (!reads.has(key)) reads.set(key, readUtf8(this.target(key)));
        return reads.get(key);
      };
      const tx: TeamTransaction = {
        identities: () =>
          fs
            .readdirSync(this.root, { withFileTypes: true })
            .filter((d) => d.isDirectory() && /^team_[a-f0-9-]{36}$/.test(d.name))
            .map((d) => d.name)
            .sort(),
        threadIdentities: (teamId: string) => {
          const dir = path.join(this.root, assertTeamId(teamId), 'threads');
          if (!fs.existsSync(dir)) return [];
          return fs
            .readdirSync(dir, { withFileTypes: true })
            .filter((d) => d.isDirectory() && /^tth_[a-f0-9-]{36}$/.test(d.name))
            .map((d) => d.name)
            .sort();
        },
        read,
        write: (key, value) => {
          read(key);
          writes.set(key, value);
        },
        audit: (domain, event, fields) => {
          pendingAudits.push({ domain, event, fields });
        },
      };

      const result = fn(tx);
      if (writes.size === 0 && !identity) {
        for (const a of pendingAudits) this.audit(a.domain, a.event, a.fields);
        return { result, replayed: false };
      }

      const changes: Change[] = [];
      for (const [key, value] of writes) {
        const before = reads.get(key);
        if (before === value) continue;
        changes.push({
          key,
          before: hashOrNull(before),
          after: hashOrNull(value),
          ...(value !== undefined ? { data: value } : {}),
        });
      }

      const stageId = randomUUID();
      const payload = JSON.stringify({
        changes,
        ...(identity ? { receipt: identity.receipt, request: identity.request, result } : {}),
      });
      writeTextFileAtomic(checkedPath(this.root, `staging/${stageId}.json`), payload);
      const intent: Intent = {
        stage: stageId,
        checksum: sha256(payload),
        ...(identity ? { receipt: identity.receipt, request: identity.request } : {}),
      };
      writeTextFileAtomic(this.journal, JSON.stringify(intent));
      this.apply(intent);
      for (const a of pendingAudits) this.audit(a.domain, a.event, a.fields);
      this.options.afterWrite?.();
      return { result, replayed: false };
    });
  }

  private apply(intent: Intent): void {
    const stagePath = checkedPath(this.root, `staging/${teamSegment(intent.stage)}.json`);
    const raw = readUtf8(stagePath);
    if (!raw || sha256(raw) !== intent.checksum) throw Error('TEAM_JOURNAL_CORRUPT');
    const stage = JSON.parse(raw) as {
      changes: Change[];
      receipt?: string;
      request?: string;
      result?: unknown;
    };
    for (const c of stage.changes) {
      const file = this.target(c.key);
      const current = hashOrNull(readUtf8(file));
      if (current === c.after) continue;
      if (current !== c.before) throw Error('TEAM_RECOVERY_CONFLICT');
      if (c.data === undefined) fs.rmSync(file, { force: true });
      else writeTextFileAtomic(file, c.data);
    }
    if (stage.receipt && stage.request) {
      writeTextFileAtomic(
        checkedPath(this.root, `receipts/${teamSegment(stage.receipt)}.json`),
        JSON.stringify({ request: stage.request, result: stage.result }),
      );
    }
    writeTextFileAtomic(this.journal, '');
    fs.rmSync(stagePath, { force: true });
  }
}
