/**
 * @fileoverview 跨端共享会话消息状态账本（Thread State Ledger）。
 *
 * 设计约束与不变量（借鉴 Alma `threadStateLedger.ts`）：
 * 1. 快照合并不直接覆盖：服务端拉取快照必须在请求前记录 `requestedAt`，经 `reconcileSnapshot` 合并；
 * 2. 删除必须有证明（Proof-of-Removal）：仅当消息已 tombstone、处于待替换窗口、已被同 `SendKey` 落盘消息替换，
 *    或 `requestedAt > lastLiveWriteAt` 时才允许从视图移除，否则一律 merge-only 并触发 VanishGuard；
 * 3. UI 身份统一使用 `SendKey`（`optimisticId ?? id`），消除乐观气泡被持久化消息替换时的二次入场抖动；
 * 4. 广播事件禁止语义过载：`reason === 'reset'` 的同步/重置事件不触发回合完成副作用；
 * 5. 纯函数、零 Node/DOM 依赖，Desktop 与 Mobile 共用同一状态契约。
 */

/** 账本追踪的消息最小结构契约。 */
export interface LedgerMessage {
  readonly id: string;
  readonly optimisticId?: string;
}

/** 快照合并选项。 */
export interface ReconcileSnapshotOptions {
  /** 发起本次服务端快照拉取前捕获的毫秒时间戳。 */
  readonly requestedAt: number;
  /** VanishGuard 检测到未授权消息丢失并自愈保底时回调。 */
  readonly onVanishDetected?: (preservedIds: readonly string[]) => void;
}

/** 快照合并结果。 */
export interface ReconcileSnapshotResult<T extends LedgerMessage> {
  readonly messages: readonly T[];
  readonly vanishGuardTriggered: boolean;
  readonly preservedIds: readonly string[];
}

const DEFAULT_MAX_LEDGER_ENTRIES = 1_000;
const PENDING_REPLACEMENT_TTL_MS = 5 * 60 * 1000;

function boundMap(map: Map<string, number>, maxEntries: number): void {
  if (map.size <= maxEntries) return;
  const excess = map.size - maxEntries;
  let removed = 0;
  for (const key of map.keys()) {
    map.delete(key);
    removed += 1;
    if (removed >= excess) break;
  }
}

/**
 * 计算消息的稳定 UI 渲染身份键（`SendKey`）。
 * 乐观发送气泡与服务端落盘消息共享同一 `optimisticId`，从而保留高度缓存、动画状态与滚动锚点。
 */
export function resolveSendKey(message: LedgerMessage): string {
  return message.optimisticId && message.optimisticId.length > 0
    ? message.optimisticId
    : message.id;
}

/**
 * 门控回合结束类副作用（通知、自动审查、声音提示等）：
 * 仅非 `reset` 原因的真实回合流转返回 `true`，重连/重置广播返回 `false`。
 */
export function isTurnCompletionEvent(event: {
  readonly reason?: 'reset' | 'normal';
}): boolean {
  return event.reason !== 'reset';
}

/**
 * 跨端会话消息状态账本实例：维护单会话的实时写入水位、墓碑集合与待替换集合，并提供防回退快照合并。
 */
export class ThreadStateLedger {
  private readonly liveWrites = new Map<string, number>();
  private readonly tombstones = new Map<string, number>();
  private readonly pendingReplacements = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_MAX_LEDGER_ENTRIES) {
    this.maxEntries = Math.max(64, maxEntries);
  }

  /** 记录实时流式/推送事件写入该消息的时间水位。 */
  markLiveWrite(messageId: string, now = Date.now()): void {
    this.liveWrites.set(messageId, now);
    this.tombstones.delete(messageId);
    boundMap(this.liveWrites, this.maxEntries);
  }

  /** 查询消息最近一次实时写入水位。 */
  getLiveWriteTime(messageId: string): number | undefined {
    return this.liveWrites.get(messageId);
  }

  /** 记录显式删除/回滚墓碑，防止旧快照复活已删除消息。 */
  addTombstone(messageId: string, now = Date.now()): void {
    this.tombstones.set(messageId, now);
    this.liveWrites.delete(messageId);
    boundMap(this.tombstones, this.maxEntries);
  }

  /** 判断消息是否已被显式删除/回滚。 */
  isTombstoned(messageId: string): boolean {
    return this.tombstones.has(messageId);
  }

  /** 标记正在重试/编辑替换的旧消息，允许其在替换窗口内合法消失。 */
  markPendingReplacement(messageId: string, now = Date.now()): void {
    this.pendingReplacements.set(messageId, now);
    boundMap(this.pendingReplacements, this.maxEntries);
  }

  /** 清除待替换标记。 */
  clearPendingReplacement(messageId: string): void {
    this.pendingReplacements.delete(messageId);
  }

  /** 判断消息是否处于合法的待替换窗口内。 */
  isPendingReplacement(messageId: string, now = Date.now()): boolean {
    const at = this.pendingReplacements.get(messageId);
    if (at === undefined) return false;
    if (now - at > PENDING_REPLACEMENT_TTL_MS) {
      this.pendingReplacements.delete(messageId);
      return false;
    }
    return true;
  }

  /**
   * 仅合并元数据补丁，绝不触碰消息数组（用于缓存预热或标题/状态局部更新）。
   */
  applyMetadataPatch<TState extends Record<string, unknown>>(
    prev: TState,
    patch: Partial<Omit<TState, 'messages'>>,
  ): TState {
    const next: Record<string, unknown> = { ...prev };
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'messages') continue;
      next[key] = value;
    }
    return next as TState;
  }

  /**
   * 将服务端快照与本地实时消息列表安全合并，遵循 Proof-of-Removal 不变量并执行 VanishGuard 哨兵检测。
   */
  reconcileSnapshot<T extends LedgerMessage>(
    prev: readonly T[],
    snapshot: readonly T[],
    options: ReconcileSnapshotOptions,
  ): ReconcileSnapshotResult<T> {
    const now = Date.now();
    const local = new Map(prev.map((msg) => [msg.id, msg]));
    const filteredSnapshot = snapshot
      .filter((msg) => !this.isTombstoned(msg.id))
      .map((msg) =>
        (this.liveWrites.get(msg.id) ?? -1) >= options.requestedAt &&
        !this.isPendingReplacement(msg.id, now)
          ? (local.get(msg.id) ?? msg)
          : msg,
      );
    const snapshotById = new Set(filteredSnapshot.map((msg) => msg.id));
    const snapshotBySendKey = new Set(filteredSnapshot.map((msg) => resolveSendKey(msg)));

    const preserved: T[] = [];
    const preservedIds: string[] = [];

    for (const oldMsg of prev) {
      if (this.isTombstoned(oldMsg.id)) continue;
      if (snapshotById.has(oldMsg.id) || snapshotBySendKey.has(resolveSendKey(oldMsg))) continue;
      if (this.isPendingReplacement(oldMsg.id, now)) continue;

      const lastLiveAt = this.liveWrites.get(oldMsg.id);
      const provedOutdated = lastLiveAt !== undefined && options.requestedAt > lastLiveAt;
      if (provedOutdated) continue;

      // 缺少合法删除证明：强制保留（merge-only）并记入 VanishGuard 哨兵。
      preserved.push(oldMsg);
      preservedIds.push(oldMsg.id);
    }

    const vanishGuardTriggered = preservedIds.length > 0;
    if (vanishGuardTriggered) {
      options.onVanishDetected?.(preservedIds);
    }

    return {
      messages: preserved.length > 0 ? [...filteredSnapshot, ...preserved] : filteredSnapshot,
      vanishGuardTriggered,
      preservedIds,
    };
  }

  /** 重置全部账本状态（会话销毁或测试复位）。 */
  reset(): void {
    this.liveWrites.clear();
    this.tombstones.clear();
    this.pendingReplacements.clear();
  }
}
