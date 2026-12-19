import type { TimelineItem } from '@kiturone/kapibala-protocol/remote';
import type { MessageView } from './types';

/**
 * 将 `timeline.delta` 增量项按 O(1) 追加/合并到移动端当前消息列表，
 * 彻底替代旧版每 1.5s `session.detach + session.attach` 重下整份全量快照的轮询模式。
 */
export function applyTimelineDeltaToMessages(
  messages: readonly MessageView[],
  items: readonly TimelineItem[],
): MessageView[] {
  if (items.length === 0) return messages as MessageView[];
  const next = [...messages];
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

    const msgIndex = findLastIndex(next, (m) => m.id === msgId);
    if (msgIndex === -1) {
      next.push({
        id: msgId,
        role,
        blocks: [
          {
            id: blockId,
            kind: blockKind,
            text,
            ...(blockKind === 'tool' ? { toolName: item.toolCallId ?? 'tool' } : {}),
          },
        ],
      });
      changed = true;
      continue;
    }

    const existingMsg = next[msgIndex]!;
    const blockIndex = existingMsg.blocks.findIndex((b) => b.id === blockId);
    if (blockIndex === -1) {
      next[msgIndex] = {
        ...existingMsg,
        blocks: [
          ...existingMsg.blocks,
          {
            id: blockId,
            kind: blockKind,
            text,
            ...(blockKind === 'tool' ? { toolName: item.toolCallId ?? 'tool' } : {}),
          },
        ],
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
