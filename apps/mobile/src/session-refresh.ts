export { replyWithReceipt } from '../../../packages/client/src/receipts';
import type { MessageView, SnapshotView } from './types';

/** 增量会替换快照对象。异步响应只能更新原订阅的最新视图，重新附着或换代后必须丢弃。 */
export function currentSnapshot(start: SnapshotView, latest: SnapshotView | undefined) {
  return latest?.subscriptionId === start.subscriptionId &&
    latest.conversationId === start.conversationId &&
    latest.sessionEpoch === start.sessionEpoch
    ? latest
    : undefined;
}

/** 同一页只保留一个在途请求；刷新期间的多次通知合并为下一次，切页后禁止继续调度。 */
export function summaryRefresh(read: () => Promise<void>) {
  let disposed = false;
  let running = false;
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    if (disposed) return;
    dirty = true;
    if (running || timer !== undefined) return;
    timer = setTimeout(async () => {
      timer = undefined;
      dirty = false;
      running = true;
      try {
        await read();
      } finally {
        running = false;
        if (dirty) schedule();
      }
    }, 250);
  }
  return {
    schedule,
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

/** 同一稳定消息 ID 以更新的内容为准，分页只往前补，不重复显示首屏锚点。 */
export function prependHistory(
  older: readonly MessageView[],
  current: readonly MessageView[],
): MessageView[] {
  const seen = new Set(current.map((item) => item.id));
  const prefix: MessageView[] = [];
  for (const item of older) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    prefix.push(item);
  }
  return [...prefix, ...current];
}

/** 流式刷新只替换重叠的尾部，已翻出的历史沿用原游标。找不到锚点或历史换代时整页替换。 */
export function restoreHistory(
  previous: SnapshotView | undefined,
  next: SnapshotView,
): SnapshotView {
  if (
    !previous?.expanded ||
    previous.conversationId !== next.conversationId ||
    previous.sessionEpoch !== next.sessionEpoch ||
    !next.truncated
  )
    return next;
  const anchor = previous.messages.findIndex((item) => item.id === next.messages[0]?.id);
  if (anchor < 0) return next;
  return {
    ...next,
    expanded: true,
    historyCursor: previous.historyCursor,
    truncated: previous.truncated,
    messages: prependHistory(previous.messages.slice(0, anchor), next.messages),
  };
}

/**
 * 仅核对尚未结算的发送，不重发正文。权限撤销或结果未知时结束查询，
 * 瞬时失败保留标识，旧订阅的迟到响应不能清掉新发送的回执。
 */
export async function checkPendingOperation(
  pending: import('../../../packages/client/src/receipts').PendingReceiptStore,
  key: string,
  operationId: string,
  isCurrent: () => boolean,
  query: () => Promise<unknown>,
) {
  const matches = () => isCurrent() && pending.get(key) === operationId;
  try {
    const result = (await query()) as { status: string };
    if (!matches()) return;
    pending.delete(key);
    return result.status === 'accepted' ? 'accepted' : 'unknown';
  } catch (err) {
    if (!matches()) return;
    if (err instanceof Error && err.message === 'FORBIDDEN') pending.delete(key);
    throw err;
  }
}
