import { randomBytes } from 'node:crypto';
import {
  REMOTE_LIMITS,
  type TimelineFetchResult,
  type TimelineHistoryParams,
  type TimelineHistoryResult,
  type TimelineItem,
} from '@kiturone/kapibala-protocol/remote';
/** 分页令牌有效期（5 分钟）。 */
export const PAGE_TOKEN_TTL_MS = REMOTE_LIMITS.cursorTtlMs;
/** 单逻辑页序列化 UTF-8 上限（512 KiB）。 */
export const MAX_LOGICAL_PAGE_BYTES = REMOTE_LIMITS.pageBytes;
/** 单页默认最大项数（40）。 */
export const MAX_PAGE_ITEMS = REMOTE_LIMITS.pageMessages;

/** 同一会话的驻留窗口，首条序号恒为 baseSeq + 1。 */
export interface SessionLedger {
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
  /** 权威快照自身也可能超过窗口。相同裁剪位置只允许重建一次。 */
  rebuiltBase?: number;
}

interface StoredPageToken {
  readonly subject: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly projectionId: string;
  readonly mode: 'delta' | 'reset' | 'history';
  readonly afterSeq: number;
  readonly upperSeq: number;
  readonly throughSeq: number;
  readonly expiresAt: number;
}

/** 两类游标共用容量与生命周期，方向、授权主体和投影必须匹配。 */
export class TimelinePages {
  private readonly tokens = new Map<string, StoredPageToken>();
  constructor(private readonly now: () => number) {}
  /** 只接受原订阅签发的正向续页，失效时由调用方重读基线。 */
  resume(
    input: { pageToken: string; subject: string; sessionId: string; projectionId: string },
    ledger: SessionLedger,
    maxItems: number,
    project: (item: TimelineItem) => TimelineItem,
  ) {
    const tok = this.tokens.get(input.pageToken);
    if (
      tok &&
      tok.mode !== 'history' &&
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
  }
  /** 依照固定上界向前取页，超出字节预算即签发一次性令牌。 */
  slicePage(args: {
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
      nextPageToken = this.issue({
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

  private issue(token: StoredPageToken) {
    this.pruneExpiredTokens();
    while (this.tokens.size >= 1024) {
      const first = this.tokens.keys().next().value;
      if (!first) break;
      this.tokens.delete(first);
    }
    const id = randomBytes(16).toString('base64url');
    this.tokens.set(id, token);
    return id;
  }
  /** 从最新页向更早处回翻，按序返回。窗口裁剪或代际变化要求重新取页，不能当作空页。 */
  history(
    input: TimelineHistoryParams & {
      subject: string;
      projectItem?: (item: TimelineItem) => TimelineItem;
    },
    ledger: SessionLedger,
  ): TimelineHistoryResult {
    const { sessionId, subject, epoch, projectionId, before } = input;
    const token = before ? this.tokens.get(before) : undefined;
    if (
      ledger.evicted ||
      ledger.epoch !== epoch ||
      (before &&
        (!token ||
          token.mode !== 'history' ||
          token.epoch !== epoch ||
          token.subject !== subject ||
          token.sessionId !== sessionId ||
          token.projectionId !== projectionId ||
          token.expiresAt <= this.now()))
    )
      throw new Error('HISTORY_STALE');
    let index = (token?.throughSeq ?? ledger.headSeq) - ledger.baseSeq;
    if (token && (index <= 0 || token.afterSeq !== ledger.baseSeq))
      throw new Error('HISTORY_STALE');
    const items: TimelineItem[] = [];
    const limit = Math.max(1, Math.min(MAX_PAGE_ITEMS, input.limit ?? MAX_PAGE_ITEMS));
    let bytes = 0;
    while (index > 0 && items.length < limit) {
      const raw = ledger.items[index - 1]!;
      const projected = input.projectItem
        ? fitItem(input.projectItem(raw))
        : { item: raw, bytes: ledger.itemBytes[index - 1]! };
      bytes += projected.bytes + 2;
      if (bytes > MAX_LOGICAL_PAGE_BYTES - 4096) break;
      items.push(projected.item);
      index--;
    }
    if (before) this.tokens.delete(before);
    ledger.lastAccessAt = this.now();
    const nextBefore =
      index > 0
        ? this.issue({
            sessionId,
            subject,
            epoch,
            projectionId,
            mode: 'history',
            afterSeq: ledger.baseSeq,
            upperSeq: ledger.headSeq,
            throughSeq: ledger.baseSeq + index,
            expiresAt: this.now() + PAGE_TOKEN_TTL_MS,
          })
        : undefined;
    return {
      epoch,
      projectionId,
      items: items.reverse(),
      hasMore: !!nextBefore,
      ...(nextBefore ? { nextBefore } : {}),
    };
  }
  /** 换代后立即丢弃旧窗口的令牌。 */
  invalidateTokensForSession(sessionId: string): void {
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
export function rangeIndices(
  ledger: SessionLedger,
  afterSeq: number,
  upperSeq: number,
): { readonly startIdx: number; readonly endIdx: number } {
  const startIdx = Math.max(0, afterSeq - ledger.baseSeq);
  const endIdx = Math.min(ledger.items.length, Math.max(startIdx, upperSeq - ledger.baseSeq));
  return { startIdx, endIdx };
}

/** 本机投影复用已记账的字节长度。 */
export function identity(item: TimelineItem): TimelineItem {
  return item;
}

/** 以实际 JSON 字节限制单条项，转义膨胀时降级为有界摘要，同时返回单次序列化结果供落盘与记账复用。 */
export function fitItem(item: TimelineItem): {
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
