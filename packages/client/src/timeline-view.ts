import { TimelineDeltaEvent, type TimelineItem } from '@kiturone/kapibala-protocol/remote';
import type { SubscriptionObserver } from './subscriptions.js';
import type { TimelineViewState } from './types.js';
interface BufferedFrame {
  readonly event: TimelineDeltaEvent;
  readonly bytes: number;
}

/** 同一会话仅持有一份视图，观察者共享游标与终态去重表。 */
export interface OwnedEntry {
  readonly sessionId: string;
  readonly workspaceId?: string;
  readonly observers: Set<SubscriptionObserver>;
  remoteSubscriptionId: string | null;
  epoch: number | null;
  projectionId: string | null;
  lastSeq: number;
  items: TimelineItem[];
  readonly appliedKeys: Set<string>;
  readonly terminalToolCalls: Set<string>;
  status: TimelineViewState['status'];
  /** 引导期或追页期暂存的实时增量帧。 */
  buffer: BufferedFrame[];
  bufferedBytes: number;
  bufferOverflowed: boolean;
  /** 单订阅串行恢复令牌，丢弃过期的并发或旧代恢复结果。 */
  syncToken: number;
  resyncTarget?: number;
  syncingPromise: Promise<void> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryAttempt: number;
  /** 不可变快照缓存：仅在 `items` / 元数据变更时失效重建，消除高频 `timeline.delta` 的 O(N²) 数组拷贝。 */
  cachedSnapshot: TimelineViewState | null;
}

/** 单会话客户端视图最多保留的条目上限，与服务端 10,000 行保持一致，防长会话内存无限增长。 */
const MAX_CLIENT_TIMELINE_ITEMS = 10_000;

/** 初始化单会话订阅条目。 */
export function createOwnedEntry(sessionId: string, workspaceId?: string): OwnedEntry {
  return {
    sessionId,
    workspaceId,
    observers: new Set(),
    remoteSubscriptionId: null,
    epoch: null,
    projectionId: null,
    lastSeq: 0,
    items: [],
    appliedKeys: new Set(),
    terminalToolCalls: new Set(),
    status: 'idle',
    buffer: [],
    bufferedBytes: 0,
    bufferOverflowed: false,
    syncToken: 0,
    syncingPromise: null,
    retryTimer: null,
    retryAttempt: 0,
    cachedSnapshot: null,
  };
}

function itemKey(item: TimelineItem): string {
  return `${item.epoch}:${item.seq}:${item.itemIndex}`;
}

/** 全部重置页到齐后一次替换，避免观察者看到跨代混合视图。 */
export function replaceBaseline(
  entry: OwnedEntry,
  epoch: number,
  projectionId: string,
  headSeq: number,
  items: readonly TimelineItem[],
): void {
  entry.epoch = epoch;
  entry.projectionId = projectionId;
  entry.lastSeq = headSeq;
  entry.items = [];
  entry.appliedKeys.clear();
  entry.terminalToolCalls.clear();
  applyItems(entry, items);
}

/** 按代际、水位与页内下标去重，终态工具调用不可被迟到增量覆盖。 */
export function applyItems(entry: OwnedEntry, items: readonly TimelineItem[]): void {
  let mutated = false;
  for (const item of items) {
    const key = itemKey(item);
    if (entry.appliedKeys.has(key)) continue;
    if (item.kind === 'tool_call' && item.toolCallId) {
      if (entry.terminalToolCalls.has(item.toolCallId) && !item.terminal) {
        // 终态不可被迟到的非终态更新覆盖
        continue;
      }
      if (item.terminal) {
        entry.terminalToolCalls.add(item.toolCallId);
      }
    }
    entry.appliedKeys.add(key);
    entry.items.push(item);
    mutated = true;
  }
  if (mutated) {
    if (entry.items.length > MAX_CLIENT_TIMELINE_ITEMS) {
      const overflow = entry.items.length - MAX_CLIENT_TIMELINE_ITEMS;
      const evicted = entry.items.slice(0, overflow);
      entry.items = entry.items.slice(overflow);
      for (const old of evicted) entry.appliedKeys.delete(itemKey(old));
    }
    entry.cachedSnapshot = null;
  }
}

/** 清空单订阅的引导期/重同步期暂存缓冲。 */
export function resetTransientBuffer(entry: OwnedEntry): void {
  entry.buffer = [];
  entry.bufferedBytes = 0;
  entry.bufferOverflowed = false;
}

/** 按序消费暂存帧，遇到跨代或缺口时返回 `true` 提示调用方重新拉页。 */
export function consumeBufferedFrames(
  entry: OwnedEntry,
  frames: readonly BufferedFrame[],
): boolean {
  for (const { event } of frames) {
    if (entry.epoch === null || event.epoch !== entry.epoch) return true;
    if (event.seq <= entry.lastSeq) continue;
    if (event.prevSeq !== entry.lastSeq) return true;
    applyItems(entry, event.items);
    entry.lastSeq = event.seq;
  }
  return false;
}

/** 应用单页 `timeline.fetch` 结果到暂存基线或增量视图，返回下一轮分页状态。 */
export function applyFetchPage(
  entry: OwnedEntry,
  page:
    | {
        readonly mode: 'reset';
        readonly reason: string;
        readonly epoch: number;
        readonly projectionId: string;
        readonly headSeq: number;
        readonly items: readonly TimelineItem[];
        readonly hasMore: boolean;
        readonly nextPageToken?: string;
      }
    | {
        readonly mode: 'delta';
        readonly epoch: number;
        readonly projectionId: string;
        readonly throughSeq: number;
        readonly items: readonly TimelineItem[];
        readonly hasMore: boolean;
        readonly nextPageToken?: string;
      },
  state: { stagedReset: TimelineItem[] | null; baseline: string | undefined },
  isContinuation = false,
): { hasMore: boolean; pageToken: string | undefined } {
  if (page.mode === 'reset') {
    const key = JSON.stringify([page.epoch, page.projectionId, page.headSeq]);
    if (!isContinuation || state.baseline !== key) state.stagedReset = [];
    state.baseline = key;
    state.stagedReset ??= [];
    state.stagedReset.push(...page.items);
    if (!page.hasMore) {
      replaceBaseline(entry, page.epoch, page.projectionId, page.headSeq, state.stagedReset);
      state.stagedReset = null;
    }
    return { hasMore: page.hasMore, pageToken: page.nextPageToken };
  }
  applyItems(entry, page.items);
  entry.epoch = page.epoch;
  entry.projectionId = page.projectionId;
  entry.lastSeq = Math.max(entry.lastSeq, page.throughSeq);
  entry.cachedSnapshot = null;
  return { hasMore: page.hasMore, pageToken: page.nextPageToken };
}

/**
 * 热路径轻量校验 `timeline.delta`，避免在已认证连接上每 60ms 触发完整 Zod `.strict()` + `z.record()` 反射开销。
 * 异常结构回退给完整 `TimelineDeltaEvent.safeParse` 做严格判定。
 */
export function fastParseTimelineDelta(params: unknown): TimelineDeltaEvent | null {
  if (!params || typeof params !== 'object') return null;
  const p = params as Record<string, unknown>;
  if (
    typeof p.sessionId !== 'string' ||
    typeof p.epoch !== 'number' ||
    typeof p.prevSeq !== 'number' ||
    typeof p.seq !== 'number' ||
    p.seq < p.prevSeq ||
    !Array.isArray(p.items) ||
    p.items.length > 40
  ) {
    return null;
  }
  for (const item of p.items) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof (item as TimelineItem).sessionId !== 'string' ||
      typeof (item as TimelineItem).epoch !== 'number' ||
      typeof (item as TimelineItem).seq !== 'number' ||
      typeof (item as TimelineItem).kind !== 'string'
    ) {
      const fallback = TimelineDeltaEvent.safeParse(params);
      return fallback.success ? fallback.data : null;
    }
  }
  return p as unknown as TimelineDeltaEvent;
}

/** O(items) 轻量估算引导期缓冲字节数，避免每帧重复 `JSON.stringify` + `TextEncoder` 编码。 */
export function estimateDeltaBytes(delta: TimelineDeltaEvent): number {
  let bytes = 128;
  for (const item of delta.items) {
    bytes += 120 + (item.text ? item.text.length * 2 : 0);
    if (item.payload) bytes += 256;
  }
  return bytes;
}

/** 冻结可见数组的长度，读取时才复制。淘汰换用新数组，已发出的视图仍持有原前缀。 */
export function snapshotOf(entry: OwnedEntry): TimelineViewState {
  const c = entry.cachedSnapshot;
  if (
    c &&
    c.status === entry.status &&
    c.lastSeq === entry.lastSeq &&
    c.epoch === entry.epoch &&
    c.projectionId === entry.projectionId
  ) {
    return c;
  }
  // 数组只追加，裁剪时另建数组。只读状态的观察者不复制正文，首次读取时固定发布时的前缀。
  const source = entry.items;
  const length = source.length;
  let items: TimelineViewState['items'] | undefined;
  const snap: TimelineViewState = {
    sessionId: entry.sessionId,
    epoch: entry.epoch,
    projectionId: entry.projectionId,
    lastSeq: entry.lastSeq,
    get items() {
      items ??= source.slice(0, length);
      return items;
    },
    status: entry.status,
  };
  entry.cachedSnapshot = snap;
  return snap;
}
