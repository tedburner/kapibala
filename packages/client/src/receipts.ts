type WriteMethod = 'external.prompt' | 'approval.reply' | 'external.approve';
type Request = (method: WriteMethod | 'operation.get', params: unknown) => Promise<unknown>;

/** 默认待核对回执保留时长（24 小时），超时自动淘汰以防历史残留占用配额。 */
export const DEFAULT_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;

/** 允许的最大未来时钟偏移（5 分钟），超出视为异常脏数据并自动淘汰。 */
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeReceiptKey(key: string): boolean {
  return key.length > 0 && !RESERVED_KEYS.has(key);
}

/** 跨端键值存储最小接口（兼容浏览器 `localStorage` 与自定义同步存储适配器，零 Node 依赖）。 */
export interface ReceiptStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 持久化的单条待核对操作回执条目。 */
export interface PendingReceiptEntry {
  readonly operationId: string;
  readonly createdAt: number;
}

/** 待核对写操作回执存储抽象：同时兼容内存 `Map` 与跨重启持久化存储实现。 */
export interface PendingReceiptStore {
  has(key: string): boolean;
  get(key: string): string | undefined;
  set(key: string, operationId: string): unknown;
  delete(key: string): unknown;
  clear?(): void;
  pruneExpired?(now?: number): void;
}

/** 创建纯内存回执存储（供测试与无持久化环境使用）。 */
export function createMemoryReceiptStore(): PendingReceiptStore {
  return new Map<string, string>();
}

/**
 * 创建基于 `ReceiptStorageLike` 的持久化待核对回执存储：
 * - 进程重启后重新读取同一存储键即可恢复未决 `operationId`，先查 `operation.get` 防止重复执行；
 * - 读取与写入时自动按 `ttlMs`（默认 24 小时）淘汰过期条目，默认在受限环境保留内存副本。要求持久化的客户端读写失败时抛错，阻止未登记的发送。
 */
export function createStorageReceiptStore(
  storage: ReceiptStorageLike,
  storageKey = 'kpbl.pendingReceipts.v1',
  ttlMs = DEFAULT_RECEIPT_TTL_MS,
  requirePersistence = false,
): PendingReceiptStore {
  let fallback: string | null = null;
  let memoryOnly = false;
  const readMap = (now = Date.now()): Record<string, PendingReceiptEntry> => {
    const empty = Object.create(null) as Record<string, PendingReceiptEntry>;
    try {
      if (!memoryOnly) {
        try {
          fallback = storage.getItem(storageKey);
        } catch {
          if (requirePersistence) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
          memoryOnly = true;
        }
      }
      const raw = fallback;
      if (!raw) return empty;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
      const next = Object.create(null) as Record<string, PendingReceiptEntry>;
      for (const [k, v] of Object.entries(parsed)) {
        if (!isSafeReceiptKey(k) || !v || typeof v !== 'object') continue;
        const entry = v as Partial<PendingReceiptEntry>;
        if (
          typeof entry.operationId !== 'string' ||
          entry.operationId.length === 0 ||
          typeof entry.createdAt !== 'number' ||
          !Number.isFinite(entry.createdAt)
        ) {
          continue;
        }
        if (now - entry.createdAt > ttlMs || entry.createdAt > now + MAX_FUTURE_CLOCK_SKEW_MS) {
          continue;
        }
        next[k] = { operationId: entry.operationId, createdAt: entry.createdAt };
      }
      return next;
    } catch {
      if (requirePersistence) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
      return empty;
    }
  };

  const writeMap = (map: Record<string, PendingReceiptEntry>): void => {
    fallback = Object.keys(map).length === 0 ? null : JSON.stringify(map);
    if (memoryOnly) return;
    try {
      if (fallback === null) {
        storage.removeItem(storageKey);
      } else {
        storage.setItem(storageKey, fallback);
      }
    } catch {
      if (requirePersistence) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
      memoryOnly = true;
    }
  };

  return {
    has(key: string): boolean {
      if (!isSafeReceiptKey(key)) return false;
      const map = readMap();
      return Object.hasOwn(map, key);
    },
    get(key: string): string | undefined {
      if (!isSafeReceiptKey(key)) return undefined;
      const map = readMap();
      return Object.hasOwn(map, key) ? map[key]?.operationId : undefined;
    },
    set(key: string, operationId: string): void {
      if (!isSafeReceiptKey(key) || !operationId) return;
      const now = Date.now();
      const map = readMap(now);
      map[key] = { operationId, createdAt: now };
      writeMap(map);
    },
    delete(key: string): void {
      if (!isSafeReceiptKey(key)) return;
      const map = readMap();
      if (!Object.hasOwn(map, key)) return;
      delete map[key];
      writeMap(map);
    },
    clear(): void {
      fallback = null;
      try {
        storage.removeItem(storageKey);
      } catch {
        if (requirePersistence) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
      }
    },
    pruneExpired(now = Date.now()): void {
      writeMap(readMap(now));
    },
  };
}

/** 一个会话同类写操作只保留在途标识。丢回执后下次操作只查询，结果未知须提示用户核实，不自动重发。 */
export async function writeWithReceipt(
  pending: PendingReceiptStore,
  key: string,
  method: WriteMethod,
  params: { subscriptionId: string; [k: string]: unknown },
  createId: () => string,
  request: Request,
) {
  const previous = pending.get(key);
  const operationId = previous ?? createId();
  if (!previous) pending.set(key, operationId);
  const clear = () => {
    if (pending.get(key) === operationId) pending.delete(key);
  };
  try {
    if (previous) {
      const result = (await request('operation.get', {
        subscriptionId: params.subscriptionId,
        operationId,
      })) as { status?: string };
      if (pending.get(key) !== operationId) throw new Error('SERVICE_INVALIDATED');
      clear();
      if (result?.status !== 'accepted') throw new Error('OPERATION_UNKNOWN');
      return { recovered: true as const };
    }
    const result = await request(method, { ...params, operationId });
    clear();
    return { recovered: false as const, result };
  } catch (error) {
    if (
      error instanceof Error &&
      [
        'FORBIDDEN',
        'INVALID_REQUEST',
        'APPROVAL_EXPIRED',
        'APPROVAL_NOT_FOUND',
        'SUBSCRIPTION_UNKNOWN',
        'OPERATION_FAILED',
      ].includes(error.message)
    )
      clear();
    throw error;
  }
}

/** 审批号由调用端按主机、工作区、会话和审批项隔离。换线后只用新订阅查询原操作。 */
export async function replyWithReceipt(
  pending: PendingReceiptStore,
  key: string,
  params: { subscriptionId: string; approvalId: string; runId: string; choice: string },
  createId: () => string,
  request: Request,
): Promise<void> {
  await writeWithReceipt(pending, key, 'approval.reply', params, createId, request);
}
