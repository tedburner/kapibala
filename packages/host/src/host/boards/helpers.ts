/**
 * @fileoverview Boards 看板提示词构建与排序/裁剪辅助函数（保持 `scheduler.ts` ≤ 600 行）。
 */

import {
  BOARD_CONTEXT_MARKER,
  type Board,
  type BoardCard,
  type BoardCardHistoryEvent,
  type BoardCardPriority,
  DEFAULT_BOARD_PARALLEL,
  MAX_BOARD_PARALLEL,
  MAX_HISTORY_PER_CARD,
  MIN_BOARD_PARALLEL,
} from './types.js';

/** 卡片优先级排序权重（数值越小优先级越高）。 */
export const PRIORITY_WEIGHT: Readonly<Record<BoardCardPriority, number>> = {
  high: 0,
  medium: 1,
  low: 2,
};

/** 将看板并发上限裁剪到合法范围 [1, 10]。 */
export function clampParallel(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_BOARD_PARALLEL;
  return Math.max(MIN_BOARD_PARALLEL, Math.min(MAX_BOARD_PARALLEL, Math.trunc(value)));
}

/** 追加卡片历史事件并保持有界上限（40 条）。 */
export function appendHistory(
  history: readonly BoardCardHistoryEvent[],
  event: BoardCardHistoryEvent,
): BoardCardHistoryEvent[] {
  const next = [...history, event];
  return next.length > MAX_HISTORY_PER_CARD ? next.slice(next.length - MAX_HISTORY_PER_CARD) : next;
}

/** 检测将 `cardId` 的依赖更新为 `nextDeps` 是否会形成直接或间接环路（DFS）。 */
export function hasDependencyCycle(
  cards: readonly BoardCard[],
  cardId: string,
  nextDeps: readonly string[],
): boolean {
  const depMap = new Map<string, readonly string[]>();
  for (const c of cards) depMap.set(c.id, c.dependsOn);
  depMap.set(cardId, nextDeps);
  const visiting = new Set<string>([cardId]);
  const visited = new Set<string>();
  const dfs = (current: string): boolean => {
    for (const dep of depMap.get(current) ?? []) {
      if (visiting.has(dep)) return true;
      if (visited.has(dep)) continue;
      visiting.add(dep);
      if (dfs(dep)) return true;
      visiting.delete(dep);
      visited.add(dep);
    }
    return false;
  };
  return dfs(cardId);
}

/** 构建发送给卡片会话的首轮任务文本（末尾附折叠 `[Board context]` 块）。 */
export function buildBoardTaskPrompt(
  board: Board,
  card: BoardCard,
  otherOpenCards: readonly BoardCard[],
): string {
  const taskBody = card.body.trim() ? `${card.title}\n\n${card.body.trim()}` : card.title;
  const openSummary =
    otherOpenCards.length > 0
      ? otherOpenCards
          .slice(0, 12)
          .map((c) => `- [${c.column}] ${c.id}: ${c.title}`)
          .join('\n')
      : '- (none)';
  return [
    taskBody,
    BOARD_CONTEXT_MARKER,
    `Board: ${board.name} (${board.id})`,
    `Card: ${card.id} (${card.column})`,
    'Other open cards:',
    openSummary,
    'Available board tools: board_list, board_add, board_claim, board_submit.',
  ].join('\n');
}

/** 只在原进程确认退出时降级，权限不足时保留 WIP 占位。 */
export function recoverCards(loaded: { cards: readonly BoardCard[] }): BoardCard[] {
  return loaded.cards.map((card) => {
    if (card.column !== 'doing' || !['dispatched', 'running'].includes(card.runStatus)) return card;
    if (card.ownerPid) {
      try {
        process.kill(card.ownerPid, 0);
        return card;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') return card;
      }
    }
    return { ...card, runStatus: 'waiting', needsYou: true, dispatchId: undefined };
  });
}
