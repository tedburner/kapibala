import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EventLogger } from '@kiturone/kapibala';
import { withFileLockSync, writeTextFileAtomic } from '../resource/file-lock.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const hash = (value?: string) => (value === undefined ? null : digest(value));

/** 单段受管文件名，拒绝 Windows 设备、尾点、路径与备用数据流。 */
export function botSegment(name: string) {
  if (
    !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(name) ||
    name.endsWith('.') ||
    /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(name)
  )
    throw Error('BOT_PATH_DENIED');
  return name;
}

/** 逐段检查已有目录，不能通过符号链接把原子替换移出私有根。 */
function checked(root: string, key: string, dir = false) {
  let current = root;
  const parts = key.split('/');
  for (const [index, part] of parts.entries()) {
    current = path.join(
      current,
      dir && index === 0 && part === '.kapibala' ? part : botSegment(part),
    );
    const directory = dir || index < parts.length - 1;
    if (directory && !fs.existsSync(current)) fs.mkdirSync(current, { mode: 0o700 });
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (
      stat &&
      (stat.isSymbolicLink() ||
        fs.realpathSync.native(current) !== current ||
        (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1))
    )
      throw Error('BOT_PATH_DENIED');
  }
  return current;
}

function readFile(file: string) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/** 锁内同步视图。写入仅在回调成功后提交，不允许在事务内等待模型或网络。 */
export interface BotTransaction {
  /** 仅列出宿主分配的身份目录，供索引重建。 */
  identities(): string[];
  read(key: string): string | undefined;
  write(key: string, value: string | undefined): void;
}

type Change = { key: string; before: string | null; after: string | null; data?: string };
type Intent = { stage: string; checksum: string; receipt?: string; request?: string };

/** 单宿主目录的跨进程事务。意图文件仅含不透明引用，正文单独暂存，崩溃后重放未提交操作。 */
export class BotStore {
  private readonly root: string;
  private readonly journal: string;
  constructor(
    home: string,
    private readonly options: { afterWrite?(): void; logger?: EventLogger } = {},
  ) {
    this.root = checked(fs.realpathSync.native(home), '.kapibala/bots', true);
    this.journal = checked(this.root, 'operations.jsonl');
  }

  /** 主会话只使用本身份下逐段验真的空工作目录。 */
  homeWorkspace(id: string) {
    return checked(this.root, `${botSegment(id)}/home-workspace`, true);
  }

  /** 读前恢复，避免把部分提交当作有效快照。 */
  read(key: string) {
    return this.transact((tx) => tx.read(key));
  }

  /** 对外部操作保留请求摘要和最小回执。同一操作标识不得用于不同的请求。 */
  change<T>(operationId: string, request: unknown, fn: (tx: BotTransaction) => T): T {
    if (!operationId || operationId.length > 256) throw Error('INVALID_OPERATION_ID');
    return this.locked(fn, {
      receipt: digest(operationId),
      request: digest(JSON.stringify(request)),
    });
  }

  /** 内部状态更新在持锁时比较当前值，无外部回执。 */
  transact<T>(fn: (tx: BotTransaction) => T): T {
    return this.locked(fn);
  }

  private target(key: string) {
    if (/^(operations\.jsonl(?:\.lock)?|staging|receipts)(\/|$)/i.test(key))
      throw Error('BOT_PATH_DENIED');
    return checked(this.root, key);
  }

  /** 同时只发布一个待处理意图，提交后用空检查点替换。未发布的暂存文件不作为授权证据。 */
  private locked<T>(
    fn: (tx: BotTransaction) => T,
    identity?: { receipt: string; request: string },
  ): T {
    return withFileLockSync(this.journal, () => {
      const pending = readFile(this.journal);
      if (pending) this.apply(JSON.parse(pending));
      if (identity) {
        const saved = readFile(checked(this.root, `receipts/${identity.receipt}.json`));
        if (saved) {
          const previous = JSON.parse(saved);
          if (previous.request !== identity.request) throw Error('OPERATION_CONFLICT');
          return previous.result as T;
        }
      }
      const writes = new Map<string, string | undefined>();
      const originals = new Map<string, string | undefined>();
      const read = (key: string) => {
        if (!originals.has(key)) originals.set(key, readFile(this.target(key)));
        return writes.has(key) ? writes.get(key) : originals.get(key);
      };
      const result = fn({
        identities: () =>
          fs
            .readdirSync(this.root, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && /^bot_[a-f0-9-]{36}$/.test(entry.name))
            .map((entry) => entry.name)
            .sort(),
        read,
        write: (key, data) => {
          read(key);
          writes.set(key, data);
        },
      });
      if (result instanceof Promise) throw Error('BOT_ASYNC_TRANSACTION');
      if (!writes.size && !identity) return result;
      const changes: Change[] = Array.from(writes, ([key, data]) => ({
        key,
        data,
        before: hash(originals.get(key)),
        after: hash(data),
      }));
      const body = JSON.stringify({ changes, result: identity ? result : undefined });
      const intent: Intent = { ...identity, stage: randomUUID(), checksum: digest(body) };
      writeTextFileAtomic(checked(this.root, `staging/${intent.stage}.json`), body);
      writeTextFileAtomic(this.journal, `${JSON.stringify(intent)}\n`);
      this.apply(intent);
      return result;
    });
  }

  /** 审计跟随真实文件变更，恢复跳过的写入不重复通知。 */
  private audit(key: string) {
    const logger = this.options.logger;
    if (!logger) return;
    const [id, file] = key.split('/');
    if (!id || !file) return;
    const base = {
      level: 'info',
      domain: 'host.bots',
      sessionId: 'bots',
      fields: { botId: digest(id).slice(0, 16) },
    } as const;
    switch (file) {
      case 'profile.json':
        return logger.recordAudit({ ...base, event: 'bot.profile_changed' });
      case 'leases.json':
        return logger.recordAudit({ ...base, event: 'bot.lease_changed' });
      case 'memory':
        return logger.recordAudit({ ...base, event: 'bot.memory_changed' });
      case 'inbox.json':
        return logger.recordAudit({ ...base, event: 'bot.inbox_changed' });
      case 'budget.json':
        return logger.recordAudit({ ...base, event: 'bot.budget_changed' });
    }
  }

  /** 已达到目标摘要的步骤直接跳过，遇到第三种内容保留原文件和恢复证据。 */
  private apply(intent: Intent) {
    const stage = checked(this.root, `staging/${botSegment(intent.stage)}.json`);
    const body = readFile(stage);
    if (!body || digest(body) !== intent.checksum) throw Error('BOT_RECOVERY_CORRUPT');
    const { changes, result } = JSON.parse(body) as { changes: Change[]; result: unknown };
    for (const change of changes) {
      const dest = this.target(change.key);
      const current = hash(readFile(dest));
      if (current === change.after) continue;
      if (current !== change.before || hash(change.data) !== change.after)
        throw Error('BOT_RECOVERY_CONFLICT');
      if (change.data === undefined) fs.unlinkSync(dest);
      else writeTextFileAtomic(dest, change.data);
      void this.audit(change.key)?.catch(() => {});
      this.options.afterWrite?.();
    }
    if (intent.receipt)
      writeTextFileAtomic(
        checked(this.root, `receipts/${botSegment(intent.receipt)}.json`),
        JSON.stringify({ request: intent.request, result }),
      );
    writeTextFileAtomic(this.journal, '');
    fs.unlinkSync(stage);
  }
}
