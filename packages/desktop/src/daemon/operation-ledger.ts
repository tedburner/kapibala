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
  const canonical = canonicalJson(params);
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
  private readonly records = new Map<string, OperationReceipt>();
  private readonly byOperationId = new Map<string, OperationReceipt>();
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
    const key = buildScopeKey(input);
    const paramsDigest = computeOperationDigest(input.method, input.params);
    const existing = this.records.get(key);
    if (existing) {
      if (existing.paramsDigest !== paramsDigest) {
        throw new Error('OPERATION_CONFLICT');
      }
      return { duplicate: true, receipt: existing };
    }

    if (this.records.size >= this.capacity) {
      this.evictOldestSettled();
      if (this.records.size >= this.capacity) {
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
    this.records.set(key, receipt);
    this.byOperationId.set(receipt.operationId, receipt);
    this.persist();
    return { duplicate: false, receipt };
  }

  /** 标记已受理操作完成或失败。 */
  settle(
    key: string,
    outcome:
      | { readonly status: 'completed'; readonly result?: unknown }
      | { readonly status: 'failed'; readonly errorCode: string },
  ): OperationReceipt | null {
    const current = this.records.get(key);
    if (!current) return null;
    const next: OperationReceipt = {
      ...current,
      status: outcome.status,
      ...(outcome.status === 'completed'
        ? { result: outcome.result }
        : { errorCode: outcome.errorCode }),
      updatedAt: Date.now(),
    };
    this.records.set(key, next);
    this.byOperationId.set(next.operationId, next);
    this.persist();
    return next;
  }

  /** 按 `operationId` 与授权主体查询回执（供 `operation.get` 调用）。 */
  get(operationId: string, subject: string): OperationReceipt | null {
    const receipt = this.byOperationId.get(operationId);
    if (!receipt || receipt.subject !== subject) return null;
    return receipt;
  }

  private evictOldestSettled(): void {
    let victim: OperationReceipt | null = null;
    for (const rec of this.records.values()) {
      // 未决记录严禁淘汰
      if (rec.status === 'accepted') continue;
      if (!victim || rec.updatedAt < victim.updatedAt) {
        victim = rec;
      }
    }
    if (victim) {
      this.records.delete(victim.key);
      if (this.byOperationId.get(victim.operationId)?.key === victim.key) {
        this.byOperationId.delete(victim.operationId);
      }
    }
  }

  private persist(): void {
    if (!this.persistFile) return;
    const tmp = `${this.persistFile}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, records: [...this.records.values()] }), {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmp, this.persistFile);
  }

  private load(): void {
    if (!this.persistFile || !fs.existsSync(this.persistFile)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.persistFile, 'utf8')) as {
        version?: number;
        records?: OperationReceipt[];
      };
      if (parsed.version !== 1 || !Array.isArray(parsed.records)) return;
      for (const rec of parsed.records) {
        if (typeof rec?.key === 'string' && typeof rec?.operationId === 'string') {
          this.records.set(rec.key, rec);
          this.byOperationId.set(rec.operationId, rec);
        }
      }
    } catch {
      // 损坏持久化文件按空账本启动，不中断 Daemon
    }
  }
}

function buildScopeKey(input: {
  readonly subject: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly operationId: string;
}): string {
  return `${input.subject}\0${input.workspaceId}\0${input.sessionId}\0${input.epoch}\0${input.operationId}`;
}
