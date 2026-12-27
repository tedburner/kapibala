/**
 * @fileoverview 面向 Agent 的四个受控看板工具（`board_list` / `board_add` / `board_claim` / `board_submit`）。
 */

import { type Tool, ToolError, defineTool } from '@kiturone/kapibala';
import type { BoardScheduler } from './scheduler.js';
import type { BoardCardPriority } from './types.js';

/** 为指定看板调度器创建 4 个受控工具。 */
export function createBoardTools(
  scheduler: BoardScheduler,
  defaultBoardId?: string,
  ownerSessionId?: string,
): Tool[] {
  const resolveBoardId = (raw?: unknown): string => {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (defaultBoardId) return defaultBoardId;
    const first = scheduler.listBoards()[0];
    if (first) return first.board.id;
    throw new ToolError('No board available. Provide boardId or create a board first.');
  };

  const boardList = defineTool({
    name: 'board_list',
    description:
      'Read the current kanban board snapshot including ready/draft todo items, active doing cards, review items, dependency blockers, and remaining WIP slots.',
    parameters: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'Optional board ID; defaults to active board.' },
      },
      additionalProperties: false,
    },
    metadata: { permissions: ['fs:read'], dangerous: false },
    async execute(input) {
      const boardId = resolveBoardId(input.boardId);
      const view = scheduler.getBoard(boardId);
      if (!view) throw new ToolError(`Board not found: ${boardId}`);
      return {
        board: {
          id: view.board.id,
          name: view.board.name,
          parallel: view.board.parallel,
          autoClaim: view.board.autoClaim,
        },
        counts: view.counts,
        cards: view.cards.map((c) => ({
          id: c.id,
          title: c.title,
          column: c.column,
          readiness: c.readiness,
          priority: c.priority,
          runStatus: c.runStatus,
          needsYou: c.needsYou,
          blockedBy: scheduler.getUnmetDependencies(c).map((d) => d.id),
        })),
      };
    },
  });

  const boardAdd = defineTool({
    name: 'board_add',
    description:
      'Add a new task card to the board todo column (defaults to draft so auto-claim will not touch it until marked ready).',
    parameters: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        priority: { type: 'string', enum: ['low', 'medium', 'high'] },
        dependsOn: { type: 'array', items: { type: 'string' } },
      },
      required: ['title'],
      additionalProperties: false,
    },
    metadata: { permissions: ['fs:write'], dangerous: false },
    async execute(input) {
      const boardId = resolveBoardId(input.boardId);
      const res = scheduler.createCard({
        boardId,
        title: String(input.title ?? ''),
        body: typeof input.body === 'string' ? input.body : undefined,
        priority:
          input.priority === 'low' || input.priority === 'medium' || input.priority === 'high'
            ? (input.priority as BoardCardPriority)
            : 'medium',
        dependsOn: Array.isArray(input.dependsOn)
          ? input.dependsOn.filter((v): v is string => typeof v === 'string')
          : undefined,
      });
      if (!res.ok) throw new ToolError(`${res.code}: ${res.message}`);
      return { cardId: res.value.id, column: res.value.column, readiness: res.value.readiness };
    },
  });

  const boardClaim = defineTool({
    name: 'board_claim',
    description:
      'Claim a ready todo card and move it into doing. Fails with draft_locked, blocked_by_dependency, or wip_full if preconditions are not met.',
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string' },
      },
      required: ['cardId'],
      additionalProperties: false,
    },
    metadata: { permissions: ['fs:write'], dangerous: false },
    async execute(input) {
      const cardId = typeof input.cardId === 'string' ? input.cardId.trim() : '';
      const res = await scheduler.claimCard(cardId);
      if (!res.ok) throw new ToolError(`${res.code}: ${res.message}`);
      return {
        cardId: res.value.id,
        column: res.value.column,
        sessionId: res.value.sessionId,
      };
    },
  });

  const boardSubmit = defineTool({
    name: 'board_submit',
    description:
      'Submit a doing card into review with a concise delivery summary, releasing its WIP slot.',
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string' },
        summary: { type: 'string' },
      },
      required: ['cardId', 'summary'],
      additionalProperties: false,
    },
    metadata: { permissions: ['fs:write'], dangerous: false },
    async execute(input) {
      const cardId = typeof input.cardId === 'string' ? input.cardId.trim() : '';
      const summary = typeof input.summary === 'string' ? input.summary : '';
      if (!ownerSessionId) throw new ToolError('board_submit requires the owning session');
      const res = scheduler.submitCardForReview(cardId, summary, ownerSessionId);
      if (!res.ok) throw new ToolError(`${res.code}: ${res.message}`);
      return { cardId: res.value.id, column: res.value.column };
    },
  });

  return [boardList, boardAdd, boardClaim, boardSubmit];
}
