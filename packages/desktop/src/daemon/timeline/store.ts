import { randomBytes } from 'node:crypto';
import {
  REMOTE_LIMITS,
  type TimelineFetchResult,
  type TimelineItem,
} from '@kiturone/kapibala-protocol/remote';
import type { CoalescedRecord } from './coalescer.js';
import { TimelineSqlitePersistence } from './sqlite-persistence.js';

/** 单会话保留的增量行数硬上限。 */
export const MAX_SESSION_TIMELINE_ROWS = 10_000;
/** 单会话保留的增量序列化字节硬上限（16 MiB）。 */
export const MAX_SESSION_TIMELINE_BYTES = 16 * 1024 * 1024;
/** 全局展示缓存默认总磁盘配额（512 MiB）。 */
export const DEFAULT_GLOBAL_CACHE_BYTES = 512 * 1024 * 1024;
/** 分页令牌有效期（5 分钟）。 */
export const PAGE_TOKEN_TTL_MS = REMOTE_LIMITS.cursorTtlMs;
/** 单逻辑页序列化 UTF-8 上限（512 KiB）。 */
export const MAX_LOGICAL_PAGE_BYTES = REMOTE_LIMITS.pageBytes;
/** 单页默认最大项数（40）。 */
export const MAX_PAGE_ITEMS = REMOTE_LIMITS.pageMessages;

interface SessionLedger {
  readonly sessionId: string;
  epoch: number;
  headSeq: number;
  baseSeq: number;
  items: TimelineItem[];
  /** 与 `items` 一一对应的 UTF-8 序列化字节长缓存，消除淘汰与分页时的重复 `JSON.stringify`。 */
  itemBytes: number[];
  approxBytes: number;
  lastAccessAt: number;
  evicted?: boolean;
}

interface StoredPageToken {
  readonly subject: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly projectionId: string;
  readonly mode: 'delta' | 'reset';
  readonly afterSeq: number;
  readonly upperSeq: number;
  readonly throughSeq: number;
  readonly expiresAt: number;
}

/**
 * 基于 `node:sqlite` WAL 的 Timeline 持久化存储与 O(1) 索引分页引擎。
 *
 * 设计取舍：
 * - 持久化使用内置 `node:sqlite`（`WAL` + `synchronous=NORMAL`），单事务增量写行，彻底消除
 *   16 MiB 全量 JSON 检查点同步落盘卡顿与 Windows 高频 `fsync` 抖动；
 * - 内存索引保持 `items[i].seq === baseSeq + i + 1` 的连续不变量，`fetch()` 直接 O(1) 切片；
 * - 单会话超 10,000 行或 16 MiB 时先在事务内删除旧行再推进 `baseSeq`，全局超 512 MiB 按 LRU 淘汰冷会话。
 */
export class TimelineStore {
  private readonly rebuilders = new Map<string, () => void>();
  private readonly sessions = new Map<string, SessionLedger>();
  private readonly tokens = new Map<string, StoredPageToken>();
  private readonly globalQuotaBytes: number;
  private readonly now: () => number;
  private readonly persistence: TimelineSqlitePersistence | null = null;

  constructor(options?: {
    readonly persistDir?: string;
    readonly globalQuotaBytes?: number;
    readonly now?: () => number;
  }) {
    this.globalQuotaBytes = options?.globalQuotaBytes ?? DEFAULT_GLOBAL_CACHE_BYTES;
    this.now = options?.now ?? (() => Date.now());
    if (options?.persistDir) {
      this.persistence = new TimelineSqlitePersistence(options.persistDir);
      for (const session of this.persistence.loadAll(this.now())) {
        this.sessions.set(session.sessionId, { ...session });
      }
    }
  }

  /** 关闭底层 SQLite 连接句柄，供 Daemon 停机与测试清理目录时释放文件锁。 */
  close(): void {
    this.persistence?.close();
  }

  /** 仅活跃槽位可以从权威历史重建。槽位释放后不得继续持有会话或复用旧授权。 */
  registerRebuilder(sessionId: string, restore: () => void): () => void {
    this.rebuilders.set(sessionId, restore);
    return () => {
      if (this.rebuilders.get(sessionId) === restore) this.rebuilders.delete(sessionId);
    };
  }

  /** 读取会话当前 `(epoch, headSeq)`；不存在时初始化为 `(1, 0)`。 */
  headOf(sessionId: string): { readonly epoch: number; readonly headSeq: number } {
    const ledger = this.ensureSession(sessionId);
    return { epoch: ledger.epoch, headSeq: ledger.headSeq };
  }

  /**
   * 原子提交一批合并后的记录：递增 `seq`、单事务落盘 SQLite，成功后更新内存索引并返回新分配水位的 `TimelineItem[]`。
   * 失败边界：SQLite 事务失败时内存状态零修改，绝不推进水位。
   */
  commit(
    sessionId: string,
    records: readonly CoalescedRecord[],
  ): {
    readonly epoch: number;
    readonly prevSeq: number;
    readonly seq: number;
    readonly items: TimelineItem[];
  } {
    const ledger = this.ensureSession(sessionId);
    let nextEpoch = ledger.epoch;
    let nextHeadSeq = ledger.headSeq;
    let nextBaseSeq = ledger.baseSeq;
    let epochReset = false;
    let prevSeq = ledger.headSeq;

    const committed: TimelineItem[] = [];
    const committedJson: string[] = [];
    const committedBytes: number[] = [];

    for (const rec of records) {
      if (rec.epoch < nextEpoch) continue;
      if (rec.epoch > nextEpoch) {
        nextEpoch = rec.epoch;
        epochReset = true;
        committed.length = 0;
        committedJson.length = 0;
        committedBytes.length = 0;
        prevSeq = 0;
        nextHeadSeq = 0;
        nextBaseSeq = 0;
      }
      nextHeadSeq += 1;
      const item: TimelineItem = {
        sessionId,
        epoch: nextEpoch,
        seq: nextHeadSeq,
        itemIndex: 0,
        turnId: rec.turnId,
        kind: rec.kind,
        ...(rec.messageId ? { messageId: rec.messageId } : {}),
        ...(rec.blockId ? { blockId: rec.blockId } : {}),
        ...(rec.toolCallId ? { toolCallId: rec.toolCallId } : {}),
        ...(rec.text !== undefined ? { text: rec.text } : {}),
        ...(rec.truncated ? { truncated: true } : {}),
        ...(rec.payload ? { payload: rec.payload } : {}),
        ...(rec.terminal !== undefined ? { terminal: rec.terminal } : {}),
        createdAt: rec.createdAt,
      };
      const fitted = fitItem(item);
      committed.push(fitted.item);
      committedJson.push(fitted.json);
      committedBytes.push(fitted.bytes);
    }

    if (committed.length === 0) {
      return { epoch: ledger.epoch, prevSeq, seq: ledger.headSeq, items: [] };
    }

    // 计算压缩与淘汰目标（先落盘再改内存，保证写盘失败时内存不变量零污染）
    const addedBytes = committedBytes.reduce((sum, b) => sum + b, 0);
    const existingCount = epochReset ? 0 : ledger.items.length;
    const totalCount = existingCount + committed.length;
    let projectedBytes = (epochReset ? 0 : ledger.approxBytes) + addedBytes;
    let evictCount = 0;
    while (
      totalCount - evictCount > MAX_SESSION_TIMELINE_ROWS ||
      projectedBytes > MAX_SESSION_TIMELINE_BYTES
    ) {
      const removedBytes =
        evictCount < existingCount
          ? ledger.itemBytes[evictCount]!
          : committedBytes[evictCount - existingCount];
      if (removedBytes === undefined) break;
      projectedBytes = Math.max(0, projectedBytes - removedBytes);
      evictCount += 1;
    }

    const finalBaseSeq =
      evictCount > 0
        ? evictCount <= existingCount
          ? ledger.items[evictCount - 1]!.seq
          : committed[evictCount - existingCount - 1]!.seq
        : nextBaseSeq;
    const now = this.now();

    // 预计算需要因全局配额淘汰的冷会话
    const victims = this.planGlobalEvictions(sessionId, projectedBytes, ledger.approxBytes);

    // 持久化单事务提交
    this.persistence?.commitBatch({
      sessionId,
      epoch: nextEpoch,
      headSeq: nextHeadSeq,
      baseSeq: finalBaseSeq,
      epochReset,
      evictCount,
      now,
      items: committed,
      itemJson: committedJson,
      itemBytes: committedBytes,
      victims,
    });

    // 磁盘事务成功后原地更新内存索引（O(batchSize)，零全数组拷贝）
    if (epochReset) {
      ledger.items = [];
      ledger.itemBytes = [];
      ledger.approxBytes = 0;
    }
    ledger.epoch = nextEpoch;
    ledger.evicted = false;
    ledger.headSeq = nextHeadSeq;
    ledger.baseSeq = finalBaseSeq;
    ledger.lastAccessAt = now;

    if (evictCount > 0) {
      if (evictCount < ledger.items.length) {
        ledger.items.splice(0, evictCount);
        ledger.itemBytes.splice(0, evictCount);
        for (let i = 0; i < committed.length; i++) {
          ledger.items.push(committed[i]!);
          ledger.itemBytes.push(committedBytes[i]!);
        }
      } else {
        const dropFromCommitted = evictCount - ledger.items.length;
        ledger.items = committed.slice(dropFromCommitted);
        ledger.itemBytes = committedBytes.slice(dropFromCommitted);
      }
    } else {
      for (let i = 0; i < committed.length; i++) {
        ledger.items.push(committed[i]!);
        ledger.itemBytes.push(committedBytes[i]!);
      }
    }
    ledger.approxBytes = projectedBytes;

    for (const victim of victims) {
      victim.evicted = true;
      victim.items = [];
      victim.itemBytes = [];
      victim.baseSeq = victim.headSeq;
      victim.approxBytes = 0;
      this.invalidateTokensForSession(victim.sessionId);
    }

    return {
      epoch: ledger.epoch,
      prevSeq,
      seq: ledger.headSeq,
      items: committed,
    };
  }

  /** 重置、回滚或切换分支时递增 `epoch` 并从新基线重建，立即作废旧游标与分页令牌。 */
  bumpEpoch(sessionId: string): { readonly epoch: number; readonly headSeq: number } {
    const ledger = this.ensureSession(sessionId);
    const nextEpoch = ledger.epoch + 1;
    const now = this.now();
    this.persistence?.bumpEpoch(sessionId, nextEpoch, now);
    ledger.epoch = nextEpoch;
    ledger.evicted = false;
    ledger.headSeq = 0;
    ledger.baseSeq = 0;
    ledger.items = [];
    ledger.itemBytes = [];
    ledger.approxBytes = 0;
    ledger.lastAccessAt = now;
    this.invalidateTokensForSession(sessionId);
    return { epoch: ledger.epoch, headSeq: ledger.headSeq };
  }

  /**
   * 固定读取上界并 O(1) 索引切片分页返回 `delta` 或 `reset` 视图，支持自定义投影函数（如远程脱敏）。
   */
  fetch(input: {
    readonly subject: string;
    readonly sessionId: string;
    readonly projectionId: string;
    readonly epoch?: number;
    readonly afterSeq?: number;
    readonly pageToken?: string;
    readonly limit?: number;
    readonly projectItem?: (item: TimelineItem) => TimelineItem;
  }): TimelineFetchResult {
    this.pruneExpiredTokens();
    let ledger = this.ensureSession(input.sessionId);
    if (ledger.evicted) {
      this.rebuilders.get(input.sessionId)?.();
      ledger = this.ensureSession(input.sessionId);
      if (ledger.evicted) throw new Error('TIMELINE_REBUILD_REQUIRED');
    }
    ledger.lastAccessAt = this.now();
    const maxItems = Math.max(1, Math.min(input.limit ?? MAX_PAGE_ITEMS, MAX_PAGE_ITEMS));
    const project = input.projectItem ?? identity;

    const resetPage = (
      reason: 'initial' | 'epoch_mismatch' | 'cursor_expired' | 'cursor_ahead',
    ): TimelineFetchResult =>
      this.slicePage({
        subject: input.subject,
        ledger,
        projectionId: input.projectionId,
        mode: 'reset',
        reason,
        upperSeq: ledger.headSeq,
        startIdx: 0,
        endIdx: ledger.items.length,
        maxItems,
        project,
        prevSeq: 0,
      });

    // 续页路径：严格校验 token 绑定主体、会话、代际与投影
    if (input.pageToken) {
      const tok = this.tokens.get(input.pageToken);
      if (
        tok &&
        tok.subject === input.subject &&
        tok.sessionId === input.sessionId &&
        tok.epoch === ledger.epoch &&
        tok.throughSeq >= ledger.baseSeq &&
        tok.projectionId === input.projectionId &&
        tok.expiresAt > this.now()
      ) {
        this.tokens.delete(input.pageToken);
        const { startIdx, endIdx } = rangeIndices(ledger, tok.throughSeq, tok.upperSeq);
        return this.slicePage({
          subject: input.subject,
          ledger,
          projectionId: input.projectionId,
          mode: tok.mode,
          reason: 'initial',
          afterSeq: tok.afterSeq,
          upperSeq: tok.upperSeq,
          startIdx,
          endIdx,
          maxItems,
          project,
          prevSeq: tok.throughSeq,
        });
      }
      return resetPage('cursor_expired');
    }

    if (input.epoch === undefined || input.afterSeq === undefined) return resetPage('initial');
    if (input.epoch !== ledger.epoch) return resetPage('epoch_mismatch');
    if (input.afterSeq > ledger.headSeq) return resetPage('cursor_ahead');
    if (input.afterSeq < ledger.baseSeq) return resetPage('cursor_expired');

    // 增量 delta 路径：O(1) 索引定位，零全表扫描
    const { startIdx, endIdx } = rangeIndices(ledger, input.afterSeq, ledger.headSeq);
    return this.slicePage({
      subject: input.subject,
      ledger,
      projectionId: input.projectionId,
      mode: 'delta',
      reason: 'initial',
      afterSeq: input.afterSeq,
      upperSeq: ledger.headSeq,
      startIdx,
      endIdx,
      maxItems,
      project,
      prevSeq: input.afterSeq,
    });
  }

  private slicePage(args: {
    readonly subject: string;
    readonly ledger: SessionLedger;
    readonly projectionId: string;
    readonly mode: 'delta' | 'reset';
    readonly reason:
      | 'initial'
      | 'epoch_mismatch'
      | 'cursor_expired'
      | 'cursor_ahead'
      | 'projection_changed';
    readonly afterSeq?: number;
    readonly upperSeq: number;
    readonly startIdx: number;
    readonly endIdx: number;
    readonly maxItems: number;
    readonly project: (item: TimelineItem) => TimelineItem;
    readonly prevSeq: number;
  }): TimelineFetchResult {
    const pageItems: TimelineItem[] = [];
    const budgetBytes = MAX_LOGICAL_PAGE_BYTES - 4096;
    let usedBytes = 0;
    let cursor = args.startIdx;

    while (cursor < args.endIdx && pageItems.length < args.maxItems) {
      const raw = args.ledger.items[cursor]!;
      const rawBytes = args.ledger.itemBytes[cursor] ?? 0;
      if (args.project === identity) {
        const itemBytes = rawBytes + 2;
        if (pageItems.length > 0 && usedBytes + itemBytes > budgetBytes) break;
        pageItems.push(raw);
        usedBytes += itemBytes;
      } else {
        if (pageItems.length > 0 && usedBytes + rawBytes + 2 > budgetBytes) break;
        const fitted = fitItem(args.project(raw));
        const itemBytes = fitted.bytes + 2;
        if (pageItems.length > 0 && usedBytes + itemBytes > budgetBytes) break;
        pageItems.push(fitted.item);
        usedBytes += itemBytes;
      }
      cursor += 1;
    }

    const hasMore = cursor < args.endIdx;
    let nextPageToken: string | undefined;
    if (hasMore) {
      this.pruneExpiredTokens();
      while (this.tokens.size >= 1_024) {
        const oldest = this.tokens.keys().next().value;
        if (oldest === undefined) break;
        this.tokens.delete(oldest);
      }
      nextPageToken = randomBytes(16).toString('base64url');
      this.tokens.set(nextPageToken, {
        subject: args.subject,
        sessionId: args.ledger.sessionId,
        epoch: args.ledger.epoch,
        projectionId: args.projectionId,
        mode: args.mode,
        afterSeq: args.afterSeq ?? 0,
        upperSeq: args.upperSeq,
        throughSeq: pageItems.at(-1)!.seq,
        expiresAt: this.now() + PAGE_TOKEN_TTL_MS,
      });
    }

    if (args.mode === 'reset') {
      return {
        mode: 'reset',
        reason: args.reason,
        epoch: args.ledger.epoch,
        projectionId: args.projectionId,
        headSeq: args.upperSeq,
        items: pageItems,
        hasMore,
        ...(nextPageToken ? { nextPageToken } : {}),
      };
    }

    const throughSeq = hasMore
      ? (pageItems[pageItems.length - 1]?.seq ?? args.prevSeq)
      : args.upperSeq;
    return {
      mode: 'delta',
      epoch: args.ledger.epoch,
      projectionId: args.projectionId,
      headSeq: args.upperSeq,
      prevSeq: args.prevSeq,
      throughSeq,
      items: pageItems,
      hasMore,
      ...(nextPageToken ? { nextPageToken } : {}),
    };
  }

  private ensureSession(sessionId: string): SessionLedger {
    let ledger = this.sessions.get(sessionId);
    if (!ledger) {
      ledger = {
        sessionId,
        epoch: 1,
        headSeq: 0,
        baseSeq: 0,
        items: [],
        itemBytes: [],
        approxBytes: 0,
        lastAccessAt: this.now(),
      };
      this.sessions.set(sessionId, ledger);
    }
    return ledger;
  }

  private planGlobalEvictions(
    keepSessionId: string,
    nextSessionBytes: number,
    prevSessionBytes: number,
  ): SessionLedger[] {
    let total = nextSessionBytes - prevSessionBytes;
    for (const s of this.sessions.values()) total += s.approxBytes;
    if (total <= this.globalQuotaBytes) return [];

    const candidates = [...this.sessions.values()]
      .filter((s) => s.sessionId !== keepSessionId && s.approxBytes > 0)
      .sort((a, b) => a.lastAccessAt - b.lastAccessAt);

    const victims: SessionLedger[] = [];
    for (const victim of candidates) {
      if (total <= this.globalQuotaBytes) break;
      total -= victim.approxBytes;
      victims.push(victim);
    }
    return victims;
  }

  private invalidateTokensForSession(sessionId: string): void {
    for (const [k, tok] of this.tokens.entries()) {
      if (tok.sessionId === sessionId) this.tokens.delete(k);
    }
  }

  private pruneExpiredTokens(): void {
    const t = this.now();
    for (const [k, tok] of this.tokens.entries()) {
      if (tok.expiresAt <= t) this.tokens.delete(k);
    }
  }
}

/** O(1) 将 `(afterSeq, upperSeq]` 映射到内存数组 `[startIdx, endIdx)` 切片区间。 */
function rangeIndices(
  ledger: SessionLedger,
  afterSeq: number,
  upperSeq: number,
): { readonly startIdx: number; readonly endIdx: number } {
  const startIdx = Math.max(0, afterSeq - ledger.baseSeq);
  const endIdx = Math.min(ledger.items.length, Math.max(startIdx, upperSeq - ledger.baseSeq));
  return { startIdx, endIdx };
}

function identity(item: TimelineItem): TimelineItem {
  return item;
}

/** 以实际 JSON 字节限制单条项，转义膨胀时降级为有界摘要，同时返回单次序列化结果供落盘与记账复用。 */
function fitItem(item: TimelineItem): {
  readonly item: TimelineItem;
  readonly json: string;
  readonly bytes: number;
} {
  const limit = MAX_LOGICAL_PAGE_BYTES - 4098;
  const json = JSON.stringify(item);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes <= limit) return { item, json, bytes };
  const { text, payload, ...rest } = item;
  const summary: TimelineItem = { ...rest, truncated: true, text: '[truncated]' };
  const summaryJson = JSON.stringify(summary);
  const summaryBytes = Buffer.byteLength(summaryJson, 'utf8');
  if (summaryBytes > limit) throw new Error('TIMELINE_ITEM_TOO_LARGE');
  return { item: summary, json: summaryJson, bytes: summaryBytes };
}
