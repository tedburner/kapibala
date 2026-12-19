import { TimelineFetchResult, TimelineResumeResult } from '@kiturone/kapibala-protocol/remote';
import type {
  TimelineDeltaEvent,
  TimelineItem,
  TimelineSubscribeResult,
} from '@kiturone/kapibala-protocol/remote';
import type { MessageView } from './types';

/** 只读订阅先按固定上界取完整投影，再补齐追赶期间的新帧。每一轮必须前进，跨投影或过期时要求重新附着。 */
export async function catchUpTimeline(
  cursor: TimelineSubscribeResult,
  current: readonly MessageView[],
  request: (method: string, params: unknown) => Promise<unknown>,
  initial = true,
) {
  const { sessionId, subscriptionId, epoch, projectionId } = cursor;
  let through = cursor.headSeq;
  let messages = current;
  let controlChanged = false;
  for (let round = 0; round < 16; round++) {
    const reset = initial && round === 0;
    const items: TimelineItem[] = [];
    const tokens = new Set<string>();
    let pageToken: string | undefined;
    let upper: number | undefined;
    do {
      const page = TimelineFetchResult.parse(
        await request('timeline.fetch', {
          sessionId,
          subscriptionId,
          projectionId,
          epoch,
          ...(pageToken ? { pageToken } : reset ? {} : { afterSeq: through }),
        }),
      );
      upper ??= page.headSeq;
      if (
        page.epoch !== epoch ||
        page.projectionId !== projectionId ||
        page.headSeq !== upper ||
        page.mode !== (reset ? 'reset' : 'delta') ||
        upper < through ||
        (page.mode === 'delta' &&
          (page.prevSeq !== through || page.throughSeq < through || page.throughSeq > upper))
      )
        throw new Error('HISTORY_STALE');
      for (const item of page.items) {
        const last = items.at(-1);
        if (
          (last &&
            (item.seq < last.seq || (item.seq === last.seq && item.itemIndex <= last.itemIndex))) ||
          item.sessionId !== sessionId ||
          item.epoch !== epoch ||
          item.seq > (page.mode === 'delta' ? page.throughSeq : upper) ||
          (!reset && item.seq <= through)
        )
          throw new Error('HISTORY_STALE');
        if (
          item.seq > cursor.headSeq &&
          ['approval_changed', 'question_changed', 'turn_settled'].includes(item.kind)
        )
          controlChanged = true;
        items.push(item);
      }
      if (page.mode === 'delta') through = page.throughSeq;
      pageToken = page.nextPageToken;
      if (
        page.hasMore !== Boolean(pageToken) ||
        (pageToken && tokens.has(pageToken)) ||
        items.length > 10000 ||
        tokens.size > 10000
      )
        throw new Error('INVALID_PAGE');
      if (pageToken) tokens.add(pageToken);
    } while (pageToken);
    if (reset) {
      through = upper;
      messages = installBaseline(current, items);
    } else {
      if (through !== upper) throw new Error('INVALID_PAGE');
      messages = applyTimelineDeltaToMessages(messages, items);
    }
    const resume = TimelineResumeResult.parse(
      await request('timeline.resume', { subscriptionId, epoch, throughSeq: through }),
    );
    if (resume.status === 'live' && resume.headSeq === through)
      return { messages, cursor: { ...cursor, headSeq: through }, controlChanged };
    if (resume.status !== 'behind' || resume.latestSeq <= through) throw new Error('HISTORY_STALE');
  }
  throw new Error('OUTPUT_CONGESTED');
}

/** 同一块直接替换，保留快照独有的图片、工具描述和已翻出的历史，避免把基线重复拼到正文。 */
function installBaseline(current: readonly MessageView[], items: TimelineItem[]) {
  const byId = new Map(current.map((m) => [m.id, m]));
  const baseline = applyTimelineDeltaToMessages([], items);
  const anchor = baseline.findIndex((m) => byId.has(m.id));
  for (const message of baseline.slice(Math.max(0, anchor))) {
    const original = byId.get(message.id);
    if (!original) {
      byId.set(message.id, message);
      continue;
    }
    const blocks = new Map(original.blocks.map((b) => [b.id, b]));
    for (const block of message.blocks) {
      const prior = blocks.get(block.id);
      if (prior?.kind === 'tool') continue;
      blocks.set(block.id, prior ? { ...prior, text: block.text } : block);
    }
    byId.set(message.id, { ...original, blocks: [...blocks.values()] });
  }
  return [...byId.values()];
}

/** 调用前须核对订阅标识。完整重放可忽略，部分重叠、缺口和跨代记录均不能直接拼接正文。 */
export function timelineAction(cursor: TimelineSubscribeResult, delta: TimelineDeltaEvent) {
  if (delta.sessionId !== cursor.sessionId || delta.epoch !== cursor.epoch) return 'reset';
  if (delta.seq <= cursor.headSeq) return 'ignore';
  if (delta.prevSeq !== cursor.headSeq) return 'reset';
  let previousSeq = delta.prevSeq;
  let previousIndex = -1;
  for (const item of delta.items) {
    if (
      item.sessionId !== delta.sessionId ||
      item.epoch !== delta.epoch ||
      item.seq <= delta.prevSeq ||
      item.seq > delta.seq ||
      item.seq < previousSeq ||
      (item.seq === previousSeq && item.itemIndex <= previousIndex)
    )
      return 'reset';
    previousSeq = item.seq;
    previousIndex = item.itemIndex;
  }
  return 'apply';
}

/** 只合并已校验连续性的增量，保留未修改消息的引用以减少列表重绘。 */
export function applyTimelineDeltaToMessages(
  messages: readonly MessageView[],
  items: readonly TimelineItem[],
): MessageView[] {
  if (items.length === 0) return messages as MessageView[];
  const next = [...messages];
  // 单帧通常命中末条。批量回放一次建立索引，避免一万条不同消息重复倒序扫描。
  const positions = items.length > 16 ? new Map(next.map((m, i) => [m.id, i])) : undefined;
  let changed = false;

  for (const item of items) {
    if (
      item.kind !== 'user_message' &&
      item.kind !== 'assistant_delta' &&
      item.kind !== 'thinking_delta' &&
      item.kind !== 'tool_call' &&
      item.kind !== 'system_notice'
    ) {
      continue;
    }

    const msgId = item.messageId ?? `${item.turnId}:${item.kind}`;
    const role: MessageView['role'] =
      item.kind === 'user_message'
        ? 'user'
        : item.kind === 'system_notice'
          ? 'system'
          : 'assistant';
    const blockId = item.blockId ?? `${msgId}:${item.kind}`;
    const blockKind: 'text' | 'thinking' | 'tool' =
      item.kind === 'thinking_delta' ? 'thinking' : item.kind === 'tool_call' ? 'tool' : 'text';
    const text = item.text ?? '';

    const msgIndex = positions
      ? (positions.get(msgId) ?? -1)
      : findLastIndex(next, (m) => m.id === msgId);
    if (msgIndex === -1) {
      positions?.set(msgId, next.length);
      next.push({ id: msgId, role, blocks: [newBlock()] });
      changed = true;
      continue;
    }
    function newBlock() {
      return {
        id: blockId,
        kind: blockKind,
        text,
        ...(blockKind === 'tool' ? { toolName: item.toolCallId ?? 'tool' } : {}),
      };
    }
    const existingMsg = next[msgIndex]!;
    const blockIndex = existingMsg.blocks.findIndex((b) => b.id === blockId);
    if (blockIndex === -1) {
      next[msgIndex] = {
        ...existingMsg,
        blocks: [...existingMsg.blocks, newBlock()],
      };
      changed = true;
      continue;
    }

    const existingBlock = existingMsg.blocks[blockIndex]!;
    const mergedText = blockKind === 'tool' ? text : `${existingBlock.text}${text}`;
    if (mergedText === existingBlock.text) continue;
    const nextBlocks = [...existingMsg.blocks];
    nextBlocks[blockIndex] = { ...existingBlock, text: mergedText };
    next[msgIndex] = { ...existingMsg, blocks: nextBlocks };
    changed = true;
  }

  return changed ? next : (messages as MessageView[]);
}

function findLastIndex<T>(arr: readonly T[], predicate: (item: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (predicate(arr[i]!)) return i;
  }
  return -1;
}
