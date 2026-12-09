import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { LogEvent, LogSink } from './index.js';

/** FileLogSink 的构造项；保留与落盘策略按通道强制，调用方传值不能放宽。 */
export interface FileLogSinkOptions {
  /** 日志目录；不存在时按 0o700 创建。 */
  directory: string;
  /** 通道前缀，同时决定文件名与保留、同步策略。 */
  prefix: 'operation' | 'audit';
  /** 单文件字节上限，超出后换下一个序号文件；缺省 10MB。 */
  maxBytes?: number;
  /** 按天保留的天数；仅 operation 通道生效，audit 恒为长期保留。 */
  retentionDays?: number;
  /** 每条写入后强制 fsync；audit 通道强制开启。 */
  sync?: boolean;
}

/** 从 `<prefix>-YYYY-MM-DD-<seq>.jsonl` 中解析末尾序号，兼容 3 位及 1000 以上多位数序号。 */
function parseLogSequence(name: string): number {
  const dash = name.lastIndexOf('-');
  if (dash < 0 || !name.endsWith('.jsonl')) return 0;
  const seq = Number(name.slice(dash + 1, -6));
  return Number.isSafeInteger(seq) && seq >= 0 ? seq : 0;
}

/** 按日期与数字序号排序自有日志文件，避免 `1000` 按字典序排到 `002` 之前。 */
function compareLogFileNames(a: string, b: string): number {
  const dateA = a.slice(0, a.lastIndexOf('-'));
  const dateB = b.slice(0, b.lastIndexOf('-'));
  if (dateA !== dateB) return dateA < dateB ? -1 : 1;
  return parseLogSequence(a) - parseLogSequence(b);
}

/** 将每条 JSONL 事件完整追加到本地文件，并按日期及文件大小轮转。 */
export class FileLogSink implements LogSink {
  readonly directory: string;
  readonly prefix: 'operation' | 'audit';
  private readonly maxBytes: number;
  private readonly retentionDays?: number;
  private readonly sync: boolean;
  /** 预编译的自有日志文件名正则，支持 3 位及 1000+ 序号。 */
  private readonly ownedFileRe: RegExp;
  /** 热路径写入状态缓存：避免每条日志都执行 `mkdirSync` + 2× `readdirSync`。 */
  private dirEnsured = false;
  private currentDate?: string;
  private currentPath?: string;
  private currentSeq = 0;
  private currentBytes = 0;
  private lastCleanupDate?: string;

  constructor(options: FileLogSinkOptions) {
    this.directory = path.resolve(options.directory);
    this.prefix = options.prefix;
    this.maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
    this.retentionDays = options.prefix === 'audit' ? undefined : options.retentionDays;
    this.sync = options.prefix === 'audit' || (options.sync ?? false);
    this.ownedFileRe = new RegExp(`^${this.prefix}-\\d{4}-\\d{2}-\\d{2}-\\d{3,}\\.jsonl$`);
  }

  async write(event: LogEvent): Promise<void> {
    const line = `${JSON.stringify(event)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    const date = event.timestamp.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid log timestamp');
    if (!this.dirEnsured) {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      this.dirEnsured = true;
    }
    const filePath = this.chooseFile(date, bytes);
    const descriptor = fs.openSync(filePath, 'a', 0o600);
    try {
      fs.writeSync(descriptor, line, undefined, 'utf8');
      if (this.sync) fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    this.currentBytes += bytes;
    if (this.retentionDays !== undefined && this.lastCleanupDate !== date) {
      this.cleanupExpired(date);
      this.lastCleanupDate = date;
    }
  }

  /** 返回该通道已占用的字节数，供宿主提示长期保留的审计用量。 */
  getUsageBytes(): number {
    if (!fs.existsSync(this.directory)) return 0;
    return fs
      .readdirSync(this.directory)
      .filter((name) => this.isOwnedFile(name))
      .reduce((total, name) => total + fs.statSync(path.join(this.directory, name)).size, 0);
  }

  /** 优先复用当天已缓存的未满文件；跨日或首次写入时扫描目录，超限时直接推进序号。 */
  private chooseFile(date: string, bytes: number): string {
    if (this.currentDate === date && this.currentPath !== undefined) {
      if (this.currentBytes + bytes <= this.maxBytes) {
        return this.currentPath;
      }
      this.currentSeq += 1;
      this.currentBytes = 0;
      this.currentPath = path.join(
        this.directory,
        `${this.prefix}-${date}-${String(this.currentSeq).padStart(3, '0')}.jsonl`,
      );
      return this.currentPath;
    }

    const dayPrefix = `${this.prefix}-${date}-`;
    const names = fs
      .readdirSync(this.directory)
      .filter((name) => name.startsWith(dayPrefix) && this.isOwnedFile(name))
      .sort(compareLogFileNames);
    const lastName = names.at(-1);
    if (lastName) {
      const lastPath = path.join(this.directory, lastName);
      const size = fs.statSync(lastPath).size;
      const lastSeq = parseLogSequence(lastName);
      if (size + bytes <= this.maxBytes) {
        this.currentDate = date;
        this.currentPath = lastPath;
        this.currentSeq = lastSeq;
        this.currentBytes = size;
        return lastPath;
      }
      this.currentSeq = lastSeq + 1;
    } else {
      this.currentSeq = 1;
    }
    this.currentDate = date;
    this.currentBytes = 0;
    this.currentPath = path.join(
      this.directory,
      `${this.prefix}-${date}-${String(this.currentSeq).padStart(3, '0')}.jsonl`,
    );
    return this.currentPath;
  }

  /** 按文件名中的日期删除早于保留期的自有文件；删除依据文件名而非文件 mtime。 */
  private cleanupExpired(currentDate: string): void {
    const current = Date.parse(`${currentDate}T00:00:00.000Z`);
    const cutoff = current - (this.retentionDays ?? 0) * 86_400_000;
    for (const name of fs.readdirSync(this.directory)) {
      if (!this.isOwnedFile(name)) continue;
      const fileDate = name.slice(this.prefix.length + 1, this.prefix.length + 11);
      if (Date.parse(`${fileDate}T00:00:00.000Z`) < cutoff) {
        fs.unlinkSync(path.join(this.directory, name));
      }
    }
  }

  private isOwnedFile(name: string): boolean {
    return this.ownedFileRe.test(name);
  }
}

/** 构造 CLI 与默认 SDK 使用的用户级运行及审计 Sink。 */
export function createDefaultLogSinks(baseDirectory = path.join(os.homedir(), '.kapibala')): {
  operationSink: FileLogSink;
  auditSink: FileLogSink;
} {
  return {
    operationSink: new FileLogSink({
      directory: path.join(baseDirectory, 'logs'),
      prefix: 'operation',
      retentionDays: 30,
    }),
    auditSink: new FileLogSink({
      directory: path.join(baseDirectory, 'audit'),
      prefix: 'audit',
      sync: true,
    }),
  };
}

/** 启动时保守关闭上次进程未完成的审计事务，绝不将其当作未执行或自动重试。 */
export async function recoverIncompleteAudit(directory: string): Promise<number> {
  if (!fs.existsSync(directory)) return 0;
  const files = fs
    .readdirSync(directory)
    .filter((name) => /^audit-\d{4}-\d{2}-\d{2}-\d{3,}\.jsonl$/.test(name))
    .sort(compareLogFileNames);
  const open = new Map<string, LogEvent>();
  for (const name of files) {
    const lines = readline.createInterface({
      input: fs.createReadStream(path.join(directory, name), { encoding: 'utf8' }),
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    for await (const line of lines) {
      if (!line) continue;
      let event: LogEvent;
      try {
        event = JSON.parse(line) as LogEvent;
      } catch {
        continue;
      }
      if (!event.operationId || typeof event.operationId !== 'string') continue;
      if (event.event === 'tool.requested') open.set(event.operationId, event);
      if (event.event === 'tool.finished' || event.event === 'audit.outcome_unknown') {
        open.delete(event.operationId);
      }
    }
  }
  const sink = new FileLogSink({ directory, prefix: 'audit' });
  let recovered = 0;
  for (const event of open.values()) {
    const processId = event.fields?.processId;
    if (typeof processId === 'number' && Number.isSafeInteger(processId) && processId > 0) {
      try {
        process.kill(processId, 0);
        continue; // 另一个仍运行的 CLI/SDK 会话拥有该操作，不能误记为崩溃。
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'EPERM') continue;
      }
    }
    await sink.write({
      schemaVersion: 1,
      timestamp: new Date().toISOString(),
      channel: 'audit',
      level: 'warn',
      domain: event.domain ?? 'core.tool',
      event: 'audit.outcome_unknown',
      sessionId: event.sessionId,
      runId: event.runId,
      operationId: event.operationId,
      toolUseId: event.toolUseId,
      fields: { status: 'unknown_after_restart' },
    });
    recovered++;
  }
  return recovered;
}
