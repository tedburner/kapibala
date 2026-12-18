import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  REMOTE_LIMITS,
  type TimelineFetchResult,
  type TimelineItem,
} from '@kiturone/kapibala-protocol/remote';
import type { CoalescedRecord } from './coalescer.js';
import { TimelineJournal } from './journal.js';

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
 * Timeline 持久化存储与确定性分页引擎。
 *
 * 前置约束：
 * - 同一会话的写入在同一串行持久化事务中追加行、递增 `seq` 并更新头水位；
 * - 单会话超 10,000 行或 16 MiB 时先原子落盘新检查点再淘汰旧增量；全局超 512 MiB 按 LRU 淘汰冷会话缓存；
 * - 单逻辑页严格满足 `<= 40 项` 且序列化 UTF-8 `<= 512 KiB`，超大单回合自动拆页，绝不以空页死循环。
 */
export class TimelineStore {
  private readonly rebuilders = new Map<string, () => void>();
  private readonly journal = new TimelineJournal();
  private readonly sessions = new Map<string, SessionLedger>();
  private readonly tokens = new Map<string, StoredPageToken>();
  private readonly globalQuotaBytes: number;
  private readonly persistDir: string | null;
  private readonly now: () => number;

  constructor(options?: {
    readonly persistDir?: string;
    readonly globalQuotaBytes?: number;
    readonly now?: () => number;
  }) {
    this.persistDir = options?.persistDir ?? null;
    this.globalQuotaBytes = options?.globalQuotaBytes ?? DEFAULT_GLOBAL_CACHE_BYTES;
    this.now = options?.now ?? (() => Date.now());
    if (this.persistDir) {
      fs.mkdirSync(this.persistDir, { recursive: true });
      this.loadPersisted();
    }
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
   * 原子提交一批合并后的记录：递增 `seq`、持久化落盘，成功后返回新分配水位的完整 `TimelineItem[]`。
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
    const current = this.ensureSession(sessionId);
    const ledger = { ...current, items: current.items.slice() };
    let prevSeq = ledger.headSeq;
    const committed: TimelineItem[] = [];

    for (const rec of records) {
      if (rec.epoch < ledger.epoch) continue;
      if (rec.epoch > ledger.epoch) {
        ledger.epoch = rec.epoch;
        ledger.evicted = false;
        committed.length = 0;
        prevSeq = 0;
        ledger.headSeq = 0;
        ledger.baseSeq = 0;
        ledger.items = [];
        ledger.approxBytes = 0;
      }
      ledger.headSeq += 1;
      const item: TimelineItem = {
        sessionId,
        epoch: ledger.epoch,
        seq: ledger.headSeq,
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
      committed.push(fitItem(item));
    }

    if (committed.length === 0) {
      return { epoch: ledger.epoch, prevSeq, seq: ledger.headSeq, items: [] };
    }

    for (const item of committed) {
      ledger.items.push(item);
      ledger.approxBytes += Buffer.byteLength(JSON.stringify(item), 'utf8');
    }
    ledger.lastAccessAt = this.now();

    // 超出单会话上限时落盘新检查点后再淘汰旧增量
    this.compactSessionIfNeeded(ledger);
    this.enforceGlobalQuota(ledger);
    this.persistSession(ledger, ledger.epoch === current.epoch ? committed : undefined);
    this.sessions.set(sessionId, ledger);

    return {
      epoch: ledger.epoch,
      prevSeq,
      seq: ledger.headSeq,
      items: committed,
    };
  }

  /** 重置、回滚或切换分支时递增 `epoch` 并从新基线重建，立即作废旧游标与分页令牌。 */
  bumpEpoch(sessionId: string): { readonly epoch: number; readonly headSeq: number } {
    const ledger = { ...this.ensureSession(sessionId) };
    ledger.epoch += 1;
    ledger.evicted = false;
    ledger.headSeq = 0;
    ledger.baseSeq = 0;
    ledger.items = [];
    ledger.approxBytes = 0;
    ledger.lastAccessAt = this.now();
    this.persistSession(ledger);
    this.sessions.set(sessionId, ledger);
    this.invalidateTokensForSession(sessionId);
    return { epoch: ledger.epoch, headSeq: ledger.headSeq };
  }

  /**
   * 固定读取上界并分页返回 `delta` 或 `reset` 视图，支持自定义投影函数（如远程脱敏）。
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
      // 后续到达的增量无法代替已淘汰的基线。缺少权威历史时明确拒绝，不将空页确认为已追平。
      this.rebuilders.get(input.sessionId)?.();
      ledger = this.ensureSession(input.sessionId);
      if (ledger.evicted) throw new Error('TIMELINE_REBUILD_REQUIRED');
    }
    ledger.lastAccessAt = this.now();
    const maxItems = Math.max(1, Math.min(input.limit ?? MAX_PAGE_ITEMS, MAX_PAGE_ITEMS));
    const project = input.projectItem ?? identity;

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
        const scoped = ledger.items.filter(
          (it) => it.seq > tok.throughSeq && it.seq <= tok.upperSeq,
        );
        return this.slicePage({
          subject: input.subject,
          ledger,
          projectionId: input.projectionId,
          mode: tok.mode,
          reason: 'initial',
          afterSeq: tok.afterSeq,
          upperSeq: tok.upperSeq,
          scoped,
          startIndex: 0,
          maxItems,
          project,
          prevSeq: tok.throughSeq,
        });
      }
      // 过期或失效令牌：回退为权威 reset
      return this.slicePage({
        subject: input.subject,
        ledger,
        projectionId: input.projectionId,
        mode: 'reset',
        reason: 'cursor_expired',
        upperSeq: ledger.headSeq,
        scoped: ledger.items,
        startIndex: 0,
        maxItems,
        project,
        prevSeq: 0,
      });
    }

    // 首次读取或缺少完整游标三元组
    if (input.epoch === undefined || input.afterSeq === undefined) {
      return this.slicePage({
        subject: input.subject,
        ledger,
        projectionId: input.projectionId,
        mode: 'reset',
        reason: 'initial',
        upperSeq: ledger.headSeq,
        scoped: ledger.items,
        startIndex: 0,
        maxItems,
        project,
        prevSeq: 0,
      });
    }

    if (input.epoch !== ledger.epoch) {
      return this.slicePage({
        subject: input.subject,
        ledger,
        projectionId: input.projectionId,
        mode: 'reset',
        reason: 'epoch_mismatch',
        upperSeq: ledger.headSeq,
        scoped: ledger.items,
        startIndex: 0,
        maxItems,
        project,
        prevSeq: 0,
      });
    }

    if (input.afterSeq > ledger.headSeq) {
      return this.slicePage({
        subject: input.subject,
        ledger,
        projectionId: input.projectionId,
        mode: 'reset',
        reason: 'cursor_ahead',
        upperSeq: ledger.headSeq,
        scoped: ledger.items,
        startIndex: 0,
        maxItems,
        project,
        prevSeq: 0,
      });
    }

    if (input.afterSeq < ledger.baseSeq) {
      return this.slicePage({
        subject: input.subject,
        ledger,
        projectionId: input.projectionId,
        mode: 'reset',
        reason: 'cursor_expired',
        upperSeq: ledger.headSeq,
        scoped: ledger.items,
        startIndex: 0,
        maxItems,
        project,
        prevSeq: 0,
      });
    }

    // 增量 delta 路径
    const scoped = ledger.items.filter(
      (it) => it.seq > input.afterSeq! && it.seq <= ledger.headSeq,
    );
    return this.slicePage({
      subject: input.subject,
      ledger,
      projectionId: input.projectionId,
      mode: 'delta',
      reason: 'initial',
      afterSeq: input.afterSeq,
      upperSeq: ledger.headSeq,
      scoped,
      startIndex: 0,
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
    readonly scoped: readonly TimelineItem[];
    readonly startIndex: number;
    readonly maxItems: number;
    readonly project: (item: TimelineItem) => TimelineItem;
    readonly prevSeq: number;
  }): TimelineFetchResult {
    const pageItems: TimelineItem[] = [];
    // 为外层 JSON 信封预留 4 KiB 余量，保证整帧实测不超过 512 KiB
    const budgetBytes = MAX_LOGICAL_PAGE_BYTES - 4096;
    let usedBytes = 0;
    let cursor = args.startIndex;

    while (cursor < args.scoped.length && pageItems.length < args.maxItems) {
      // 先用未投影的最坏预算判定，避免下一页的首项被有状态投影器提前消费。
      const raw = args.scoped[cursor]!;
      if (
        args.project !== identity &&
        pageItems.length > 0 &&
        usedBytes + Buffer.byteLength(JSON.stringify(raw)) + 2 > budgetBytes
      )
        break;
      const projected = fitItem(args.project(raw));
      const itemBytes = Buffer.byteLength(JSON.stringify(projected), 'utf8') + 2;
      if (pageItems.length > 0 && usedBytes + itemBytes > budgetBytes) {
        break;
      }
      pageItems.push(projected);
      usedBytes += itemBytes;
      cursor += 1;
    }

    const hasMore = cursor < args.scoped.length;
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
        approxBytes: 0,
        lastAccessAt: this.now(),
      };
      this.sessions.set(sessionId, ledger);
    }
    return ledger;
  }

  private compactSessionIfNeeded(ledger: SessionLedger): void {
    while (
      ledger.items.length > MAX_SESSION_TIMELINE_ROWS ||
      ledger.approxBytes > MAX_SESSION_TIMELINE_BYTES
    ) {
      const removed = ledger.items.shift();
      if (!removed) break;
      ledger.baseSeq = removed.seq;
      ledger.approxBytes = Math.max(
        0,
        ledger.approxBytes - Buffer.byteLength(JSON.stringify(removed), 'utf8'),
      );
    }
  }

  private enforceGlobalQuota(next: SessionLedger): void {
    const keepSessionId = next.sessionId;
    let total = next.approxBytes - this.ensureSession(keepSessionId).approxBytes;
    for (const s of this.sessions.values()) total += s.approxBytes;
    if (total <= this.globalQuotaBytes) return;

    const candidates = [...this.sessions.values()]
      .filter((s) => s.sessionId !== keepSessionId)
      .sort((a, b) => a.lastAccessAt - b.lastAccessAt);

    for (const victim of candidates) {
      if (total <= this.globalQuotaBytes) break;
      total -= victim.approxBytes;
      const evicted = {
        ...victim,
        evicted: true,
        items: [],
        baseSeq: victim.headSeq,
        approxBytes: 0,
      };
      this.persistSession(evicted);
      this.sessions.set(victim.sessionId, evicted);
      this.invalidateTokensForSession(victim.sessionId);
    }
  }

  private persistSession(ledger: SessionLedger, delta?: readonly TimelineItem[]): void {
    if (!this.persistDir) return;
    const safeName = Buffer.from(ledger.sessionId, 'utf8').toString('base64url');
    this.journal.write(path.join(this.persistDir, `${safeName}.json`), ledger, delta);
  }

  private loadPersisted(): void {
    if (!this.persistDir || !fs.existsSync(this.persistDir)) return;
    for (const entry of fs.readdirSync(this.persistDir)) {
      if (!entry.endsWith('.json')) continue;
      try {
        const parsed = this.journal.read(path.join(this.persistDir, entry));
        const approxBytes = parsed.items.reduce(
          (sum, it) => sum + Buffer.byteLength(JSON.stringify(it), 'utf8'),
          0,
        );
        this.sessions.set(parsed.sessionId, {
          sessionId: parsed.sessionId,
          epoch: parsed.epoch,
          headSeq: parsed.headSeq,
          baseSeq: parsed.baseSeq ?? 0,
          evicted: parsed.evicted === true || (parsed.headSeq > 0 && parsed.items.length === 0),
          items: parsed.items,
          approxBytes,
          lastAccessAt: this.now(),
        });
      } catch {
        // 损坏单文件不阻断其他会话恢复
      }
    }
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

function identity(item: TimelineItem): TimelineItem {
  return item;
}

/** 以实际 JSON 字节限制首项，转义膨胀时仅保留身份和截断标记，避免整页或单帧永久无法发送。 */
function fitItem(item: TimelineItem): TimelineItem {
  const limit = MAX_LOGICAL_PAGE_BYTES - 4098;
  if (Buffer.byteLength(JSON.stringify(item)) <= limit) return item;
  const { text, payload, ...rest } = item;
  const summary = { ...rest, truncated: true, text: '[truncated]' };
  if (Buffer.byteLength(JSON.stringify(summary)) > limit)
    throw new Error('TIMELINE_ITEM_TOO_LARGE');
  return summary;
}
