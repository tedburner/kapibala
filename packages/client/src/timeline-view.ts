import type { TimelineDeltaEvent, TimelineItem } from '@kiturone/kapibala-protocol/remote';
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
  }
}
