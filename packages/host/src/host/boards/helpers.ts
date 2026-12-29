/**
 * @fileoverview Boards 看板提示词构建与排序/裁剪辅助函数（保持 `scheduler.ts` ≤ 600 行）。
 */

import {
  BOARD_CONTEXT_MARKER,
  type Board,
  type BoardCard,
  type BoardCardHistoryEvent,
  type BoardCardPriority,
  type BoardView,
  DEFAULT_BOARD_PARALLEL,
  MAX_BOARD_PARALLEL,
  MAX_HISTORY_PER_CARD,
  MIN_BOARD_PARALLEL,
} from './types.js';

/** 等待审批仍占根卡名额，蜂群成员使用独立并发配额。 */
export function countActiveWip(cards: readonly BoardCard[], boardId: string) {
  return cards.filter(
    (c) => c.boardId === boardId && c.column === 'doing' && c.runStatus !== 'failed',
  ).length;
}

/** 普通卡片进入待验收即可解锁下游，蜂群认领额外检查缺失的依赖。 */
export function unmetDependencies(cards: readonly BoardCard[], card: BoardCard): BoardCard[] {
  if (card.dependsOn.length === 0) return [];
  const byId = new Map(cards.map((c) => [c.id, c]));
  const unmet: BoardCard[] = [];
  for (const depId of card.dependsOn) {
    const dep = byId.get(depId);
    if (dep && dep.column !== 'review' && dep.column !== 'done') {
      unmet.push(dep);
    }
  }
  return unmet;
}

/** 排序和计数都基于同一份快照，避免读时触发隐式刷新。 */
export function buildBoardView(cards: readonly BoardCard[], board: Board): BoardView {
  const boardCards = cards
    .filter((c) => c.boardId === board.id)
    .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
  const counts = {
    todo: 0,
    doing: 0,
    review: 0,
    done: 0,
    needsYou: 0,
    availableWipSlots: Math.max(0, board.parallel - countActiveWip(cards, board.id)),
  };
  for (const card of boardCards) {
    counts[card.column]++;
    if (card.needsYou) counts.needsYou++;
  }
  return { board, cards: boardCards, counts };
}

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

/** 构造新建待办卡片快照（默认草稿态并过滤跨板或重复依赖）。 */
export function buildNewBoardCard(
  boardId: string,
  boardCards: readonly BoardCard[],
  id: string,
  ts: number,
  input: {
    readonly title: string;
    readonly body?: string;
    readonly readiness?: BoardCard['readiness'];
    readonly priority?: BoardCard['priority'];
    readonly tags?: readonly string[];
    readonly dependsOn?: readonly string[];
    readonly agent?: string;
    readonly useWorktree?: boolean;
  },
): BoardCard {
  const validDeps = (input.dependsOn ?? []).filter((dep) =>
    boardCards.some((existing) => existing.id === dep),
  );
  return {
    id,
    boardId,
    title: input.title.trim() || 'Untitled Task',
    body: input.body?.trim() ?? '',
    column: 'todo',
    order: boardCards.filter((c) => c.column === 'todo').length,
    readiness: input.readiness ?? 'draft',
    priority: input.priority ?? 'medium',
    tags: [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))].slice(0, 12),
    dependsOn: [...new Set(validDeps)],
    ...(input.agent ? { agent: input.agent } : {}),
    ...(input.useWorktree !== undefined ? { useWorktree: input.useWorktree } : {}),
    runStatus: 'idle',
    needsYou: false,
    createdAt: ts,
    updatedAt: ts,
    history: [{ at: ts, event: 'created', to: 'todo' }],
  };
}

/** 合并看板卡片待办态元数据补丁。 */
export function applyBoardCardPatch(
  current: BoardCard,
  patch: Partial<
    Pick<
      BoardCard,
      'title' | 'body' | 'readiness' | 'priority' | 'tags' | 'agent' | 'useWorktree' | 'order'
    >
  >,
  filteredDeps: readonly string[] | undefined,
  ts: number,
): BoardCard {
  return {
    ...current,
    ...(patch.title !== undefined ? { title: patch.title.trim() || current.title } : {}),
    ...(patch.body !== undefined ? { body: patch.body } : {}),
    ...(patch.readiness !== undefined ? { readiness: patch.readiness } : {}),
    ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
    ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
    ...(filteredDeps !== undefined ? { dependsOn: [...filteredDeps] } : {}),
    ...(patch.agent !== undefined ? { agent: patch.agent } : {}),
    ...(patch.useWorktree !== undefined ? { useWorktree: patch.useWorktree } : {}),
    ...(patch.order !== undefined ? { order: patch.order } : {}),
    updatedAt: ts,
  };
}

/** 合并看板配置补丁并约束并发上限。 */
export function applyBoardPatch(
  current: Board,
  patch: Partial<
    Pick<
      Board,
      'name' | 'autoClaim' | 'parallel' | 'defaultWorktree' | 'defaultAgent' | 'syncToProject'
    >
  >,
  ts: number,
): Board {
  return {
    ...current,
    ...(patch.name !== undefined ? { name: patch.name.trim() || current.name } : {}),
    ...(patch.autoClaim !== undefined ? { autoClaim: patch.autoClaim } : {}),
    ...(patch.parallel !== undefined ? { parallel: clampParallel(patch.parallel) } : {}),
    ...(patch.defaultWorktree !== undefined ? { defaultWorktree: patch.defaultWorktree } : {}),
    ...(patch.defaultAgent !== undefined ? { defaultAgent: patch.defaultAgent } : {}),
    ...(patch.syncToProject !== undefined ? { syncToProject: patch.syncToProject } : {}),
    updatedAt: ts,
  };
}
