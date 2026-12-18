import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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

/**
 * 跨连接、跨槽位回收、跨重启的写入幂等账本。
 *
 * 前置约束：
 * - 作用域键固定为 `subject + workspaceId + sessionId + epoch + operationId`；
 * - 相同键同摘要返回既有回执，异摘要抛 `OPERATION_CONFLICT`；
 * - 未决记录（`accepted`）绝不因容量淘汰；若全部已满且无已结算记录可淘汰，则拒绝新请求（`OPERATION_LIMIT`）。
 */
export class OperationLedger {
  private records = new Map<string, OperationReceipt>();

  private unavailable = false;
  private readonly capacity: number;
  private readonly persistFile: string | null;

  constructor(options?: { readonly persistFile?: string; readonly capacity?: number }) {
    this.capacity = options?.capacity ?? DEFAULT_OPERATION_CAPACITY;
    this.persistFile = options?.persistFile ?? null;
    if (this.persistFile) {
      fs.mkdirSync(path.dirname(this.persistFile), { recursive: true });
      this.load();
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

    const records = new Map(this.records);
    if (records.size >= this.capacity) {
      this.evictOldestSettled(records);
      if (records.size >= this.capacity) {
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
    records.set(key, receipt);
    this.persist(records);
    this.records = records;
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
      updatedAt: Date.now(),
    };
    const records = new Map(this.records);
    records.set(key, next);
    this.persist(records);
    this.records = records;
    return next;
  }

  /** 只有当前授权主体与稳定会话身份完全一致才返回持久回执，同一设备跨会话复用 ID 不可串读。 */
  lookup(scope: OperationScope, operationId: string): OperationReceipt | undefined {
    if (this.unavailable) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    return this.records.get(buildScopeKey({ ...scope, operationId }));
  }

  /** 按 `operationId` 与授权主体查询回执（供 `operation.get` 调用）。 */
  get(operationId: string, subject: string): OperationReceipt | null {
    if (this.unavailable) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    const matches = [...this.records.values()].filter(
      (rec) => rec.operationId === operationId && rec.subject === subject,
    );
    return matches.length === 1 ? matches[0]! : null;
  }

  private evictOldestSettled(records: Map<string, OperationReceipt>): void {
    let victim: OperationReceipt | null = null;
    for (const rec of records.values()) {
      // 未决记录严禁淘汰
      if (rec.status === 'accepted') continue;
      if (!victim || rec.updatedAt < victim.updatedAt) {
        victim = rec;
      }
    }
    if (victim) records.delete(victim.key);
  }

  private persist(records: Map<string, OperationReceipt>): void {
    if (!this.persistFile) return;
    const tmp = `${this.persistFile}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, records: [...records.values()] }), {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmp, this.persistFile);
  }

  private load(): void {
    if (!this.persistFile) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.persistFile, 'utf8')) as {
        version?: number;
        records?: OperationReceipt[];
      };
      if (parsed.version !== 1 || !Array.isArray(parsed.records)) throw new Error('INVALID_LEDGER');
      for (const rec of parsed.records) {
        if (
          !rec ||
          typeof rec.operationId !== 'string' ||
          rec.key !== buildScopeKey(rec) ||
          typeof rec.paramsDigest !== 'string' ||
          !['accepted', 'completed', 'failed'].includes(rec.status) ||
          this.records.has(rec.key)
        )
          throw new Error('INVALID_LEDGER');
        this.records.set(rec.key, rec);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      // 无法排除既有操作已受理时，保留原文件并隔离远程写入，本地会话仍可用。
      this.records.clear();
      this.unavailable = true;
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
