import type { ThreadStateLedger } from '@kiturone/kapibala-client';
import { utf8 } from '@kiturone/kapibala-protocol';
import { TimelineFetchResult, TimelineResumeResult } from '@kiturone/kapibala-protocol/remote';
import type {
  TimelineDeltaEvent,
  TimelineItem,
  TimelineSubscribeResult,
} from '@kiturone/kapibala-protocol/remote';
import type { MessageView } from './types';

/** 仅暂存恢复回执前到达的实时帧。失效或超预算时立即释放，调用方重新拉取权威快照。 */
export function createRecoveryBuffer(id: string) {
  let bytes = 0;
  const frames: TimelineDeltaEvent[] = [];
  return {
    id,
    frames,
    overflow: false,
    push(frame?: TimelineDeltaEvent) {
      if (this.overflow) return;
      if (frame) bytes += utf8(JSON.stringify(frame)).length;
      if (!frame || frames.length >= 128 || bytes > 1024 * 1024) {
        this.overflow = true;
        frames.length = 0;
      } else frames.push(frame);
    },
  };
}

/** 同步快照可直接恢复，分步附着先按固定上界取完整投影。每轮必须前进，跨投影或过期时要求重新附着。 */
export async function catchUpTimeline(
  cursor: TimelineSubscribeResult,
  current: readonly MessageView[],
  request: (method: string, params: unknown) => Promise<unknown>,
  initial: boolean | 'snapshot' = true,
  ledger?: ThreadStateLedger,
) {
  const requestedAt = Date.now();
  const { sessionId, subscriptionId, epoch, projectionId } = cursor;
  let through = cursor.headSeq;
  let messages = current;
  let controlChanged = false;
  const resumeAtHead = async () => {
    const resume = TimelineResumeResult.parse(
      await request('timeline.resume', { subscriptionId, epoch, throughSeq: through }),
    );
    if (resume.status === 'live' && resume.headSeq === through)
      return { messages, cursor: { ...cursor, headSeq: through }, controlChanged };
    if (resume.status !== 'behind' || resume.latestSeq <= through) throw new Error('HISTORY_STALE');
  };
  // 新宿主已将快照与只读水位一起交付，先尝试恢复。只有确实落后时才发起补页。
  if (initial === 'snapshot') {
    const ready = await resumeAtHead();
    if (ready) return ready;
  }
  for (let round = 0; round < 16; round++) {
    const reset = initial === true && round === 0;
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
      const installed = installBaseline(current, items);
      messages = ledger
        ? ledger.reconcileSnapshot(current, installed, { requestedAt }).messages
        : installed;
    } else {
      if (through !== upper) throw new Error('INVALID_PAGE');
      messages = applyTimelineDeltaToMessages(messages, items, ledger);
    }
    const ready = await resumeAtHead();
    if (ready) return ready;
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
  ledger?: ThreadStateLedger,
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
      ledger?.markLiveWrite(msgId);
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
    ledger?.markLiveWrite(msgId);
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
