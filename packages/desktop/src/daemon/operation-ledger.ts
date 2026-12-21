import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** 操作账本默认容量上限（全局 1024 条）。 */
export const DEFAULT_OPERATION_CAPACITY = 1024;

/** 操作回执状态。 */
export type OperationStatus = 'accepted' | 'completed' | 'failed';

/** 单条持久化的操作回执记录。 */
export interface OperationReceipt {
  readonly key: string;
  readonly operationId: string;
  readonly subject: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly method: string;
  readonly paramsDigest: string;
  readonly status: OperationStatus;
  readonly result?: unknown;
  readonly errorCode?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** 计算方法与规范化业务参数的稳定 SHA-256 摘要（排除连接、订阅等瞬态字段）。 */
export function computeOperationDigest(method: string, params: unknown): string {
  const canonical = canonicalJson(
    params && typeof params === 'object' && !Array.isArray(params)
      ? Object.fromEntries(
          Object.entries(params).filter(
            ([key]) =>
              !['subscriptionId', 'connectionId', 'controlEpoch', 'hostInstanceId'].includes(key),
          ),
        )
      : params,
  );
  return createHash('sha256').update(`${method}\0${canonical}`).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
    .join(',')}}`;
}

/** 损坏账本的内部判定码；只用于打开流程的异常分支，对外统一表现为 `REMOTE_STORAGE_UNAVAILABLE`。 */
const INVALID_LEDGER = 'INVALID_LEDGER';

/** SQLite 数据库文件固定以这 16 字节魔数开头。 */
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

/**
 * 打开账本前校验既有文件确实是 SQLite 数据库。
 *
 * 前置约束：仅在持久化文件已存在时调用；空文件是合法的新库，交由 SQLite 自行初始化。
 * 失败边界：非空文件缺少完整的 SQLite 魔数头即判定损坏并抛错，由调用方隔离远程写入。
 * 设计取舍：不能依赖 SQLite 自身报错——unix VFS 把恰好 1 字节的文件报告为 0 字节（用于掩盖其在
 *   空库上写入的单字节探测符），截断成 1 字节的旧 JSON 账本会被当作空库静默覆盖，造成无法排除
 *   已受理操作却被重新受理；Windows 上同一文件才会触发 `SQLITE_NOTADB`。改为打开前显式校验，
 *   各平台一致地拒绝，恢复手段只有移走该文件。唯一的放行例外是该探测符本身：未做检查点的 WAL 库
 *   主文件可能只剩这一字节、数据全在 `-wal`，它等价于空库，不可能承载已受理的回执。
 */
function assertSqliteLedgerFile(file: string): void {
  // 空文件就是合法的新库，无需读取。
  if (fs.statSync(file).size === 0) return;
  const fd = fs.openSync(file, 'r');
  try {
    const header = Buffer.alloc(SQLITE_HEADER.length);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    const empty = bytesRead === 1 && header[0] === 0;
    if (!empty && (bytesRead < header.length || !header.equals(SQLITE_HEADER))) {
      throw new Error(INVALID_LEDGER);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 基于 `node:sqlite` WAL 的跨连接、跨重启写入幂等账本。
 *
 * 前置约束：
 * - 作用域键固定为 `subject + workspaceId + sessionId + epoch + operationId`；
 * - 相同键同摘要返回既有回执，异摘要抛 `OPERATION_CONFLICT`；
 * - 未决记录（`accepted`）绝不因容量淘汰；若全部已满且无已结算记录可淘汰，则拒绝新请求（`OPERATION_LIMIT`）；
 * - 每次 `register`/`settle` 仅做 O(1) 单行 SQLite 事务写入，消除全量 Map 克隆与全文件 JSON 重写。
 */
export class OperationLedger {
  private readonly records = new Map<string, OperationReceipt>();
  private unavailable = false;
  private readonly capacity: number;
  private readonly persistFile: string | null;
  private db: DatabaseSync | null = null;

  constructor(options?: { readonly persistFile?: string; readonly capacity?: number }) {
    this.capacity = options?.capacity ?? DEFAULT_OPERATION_CAPACITY;
    this.persistFile = options?.persistFile ?? null;
    // 仅在持久化文件已存在时于构造期加载与验真；新目录延后到首次远程写入再建库，避免无远程写入的宿主持有闲置文件锁。
    if (this.persistFile && fs.existsSync(this.persistFile)) {
      this.openAndLoad();
    }
  }

  /** 关闭底层 SQLite 连接句柄，释放文件锁。 */
  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // 忽略重复关闭
      }
      this.db = null;
    }
  }

  /**
   * 原子登记一次写操作意图。
   * 返回 `{ duplicate: true, receipt }` 表示幂等命中既有回执；`{ duplicate: false, receipt }` 表示首次受理。
   */
  register(input: {
    readonly subject: string;
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly epoch: number;
    readonly operationId: string;
    readonly method: string;
    readonly params: unknown;
  }): { readonly duplicate: boolean; readonly receipt: OperationReceipt } {
    if (this.unavailable) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    const key = buildScopeKey(input);
    const paramsDigest = computeOperationDigest(input.method, input.params);
    const existing = this.records.get(key);
    if (existing) {
      if (existing.paramsDigest !== paramsDigest) {
        throw new Error('OPERATION_CONFLICT');
      }
      return { duplicate: true, receipt: existing };
    }

    let victimKey: string | null = null;
    if (this.records.size >= this.capacity) {
      victimKey = this.findOldestSettledKey();
      if (!victimKey) {
        throw new Error('OPERATION_LIMIT');
      }
    }

    const now = Date.now();
    const receipt: OperationReceipt = {
      key,
      operationId: input.operationId,
      subject: input.subject,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      epoch: input.epoch,
      method: input.method,
      paramsDigest,
      status: 'accepted',
      createdAt: now,
      updatedAt: now,
    };

    const db = this.ensureDb();
    if (db) {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (victimKey) {
          db.prepare('DELETE FROM operation_receipts WHERE key = ?').run(victimKey);
        }
        db.prepare('INSERT INTO operation_receipts (key, updated_at, json) VALUES (?, ?, ?)').run(
          key,
          now,
          JSON.stringify(receipt),
        );
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // 忽略回滚二次异常
        }
        throw err;
      }
    }

    if (victimKey) this.records.delete(victimKey);
    this.records.set(key, receipt);
    return { duplicate: false, receipt };
  }

  /** 标记已受理操作完成或失败；终态不可变，重复结算直接返回原回执。 */
  settle(
    key: string,
    outcome:
      | { readonly status: 'completed'; readonly result?: unknown }
      | { readonly status: 'failed'; readonly errorCode: string },
  ): OperationReceipt | null {
    if (this.unavailable) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    const current = this.records.get(key);
    if (!current) return null;
    if (current.status !== 'accepted') return current;
    const now = Date.now();
    const next: OperationReceipt = {
      key: current.key,
      operationId: current.operationId,
      subject: current.subject,
      workspaceId: current.workspaceId,
      sessionId: current.sessionId,
      epoch: current.epoch,
      method: current.method,
      paramsDigest: current.paramsDigest,
      status: outcome.status,
      ...(outcome.status === 'completed'
        ? { result: outcome.result }
        : { errorCode: outcome.errorCode }),
      createdAt: current.createdAt,
      updatedAt: now,
    };
    if (this.db) {
      this.db
        .prepare('UPDATE operation_receipts SET updated_at = ?, json = ? WHERE key = ?')
        .run(now, JSON.stringify(next), key);
    }
    this.records.set(key, next);
    return next;
  }

  /** 只有当前授权主体与稳定会话身份完全一致才返回持久回执，同一设备跨会话复用 ID 不可串读。 */
  lookup(scope: OperationScope, operationId: string): OperationReceipt | undefined {
    if (this.unavailable) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    return this.records.get(buildScopeKey({ ...scope, operationId }));
  }

  /** 按 `operationId` 与授权主体查询唯一回执（供 `operation.get` 调用）。 */
  get(operationId: string, subject: string): OperationReceipt | null {
    if (this.unavailable) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    let match: OperationReceipt | null = null;
    for (const rec of this.records.values()) {
      if (rec.operationId === operationId && rec.subject === subject) {
        if (match) return null;
        match = rec;
      }
    }
    return match;
  }

  private findOldestSettledKey(): string | null {
    let victim: OperationReceipt | null = null;
    for (const rec of this.records.values()) {
      if (rec.status === 'accepted') continue;
      if (!victim || rec.updatedAt < victim.updatedAt) {
        victim = rec;
      }
    }
    return victim ? victim.key : null;
  }

  private ensureDb(): DatabaseSync | null {
    if (!this.persistFile) return null;
    if (this.db) return this.db;
    fs.mkdirSync(path.dirname(this.persistFile), { recursive: true });
    this.openAndLoad();
    if (this.unavailable) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    return this.db;
  }

  private openAndLoad(): void {
    if (!this.persistFile) return;
    let db: DatabaseSync | null = null;
    try {
      // 首次建库时文件尚不存在，直接交给 SQLite 创建；只有既有文件才需要验真。
      if (fs.existsSync(this.persistFile)) assertSqliteLedgerFile(this.persistFile);
      db = new DatabaseSync(this.persistFile);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS operation_receipts (
          key TEXT PRIMARY KEY,
          updated_at INTEGER NOT NULL,
          json TEXT NOT NULL
        );
      `);
      const rows = db.prepare('SELECT key, json FROM operation_receipts').all() as Array<{
        key: string;
        json: string;
      }>;
      for (const row of rows) {
        const rec = JSON.parse(row.json) as OperationReceipt;
        if (
          !rec ||
          typeof rec.operationId !== 'string' ||
          rec.key !== row.key ||
          rec.key !== buildScopeKey(rec) ||
          typeof rec.paramsDigest !== 'string' ||
          !['accepted', 'completed', 'failed'].includes(rec.status) ||
          this.records.has(rec.key)
        ) {
          throw new Error(INVALID_LEDGER);
        }
        this.records.set(rec.key, rec);
      }
      this.db = db;
    } catch {
      // 无法排除既有操作已受理时，保留原文件并隔离远程写入，本地会话仍可用。
      try {
        db?.close();
      } catch {
        // 忽略关闭异常
      }
      this.records.clear();
      this.unavailable = true;
      this.close();
    }
  }
}

/** 操作身份不包含短命的进程、连接或订阅编号，代际来自持久的会话分支与授权上下文。 */
export interface OperationScope {
  readonly subject: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly epoch: number;
}

function buildScopeKey(input: {
  readonly subject: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly operationId: string;
}): string {
  return JSON.stringify([
    input.subject,
    input.workspaceId,
    input.sessionId,
    input.epoch,
    input.operationId,
  ]);
}
