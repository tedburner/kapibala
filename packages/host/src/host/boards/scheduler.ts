/**
 * @fileoverview Boards 服务端状态机与自动调度器。
 *
 * 设计取舍：
 * - 所有卡片流转、WIP 并发闸门、依赖检查与自动认领均在服务端（宿主）裁决，客户端仅发意图；
 * - 严格维护草稿护栏（`draft` 卡片绝不自动派发）、单次至多派发 1 条（防止绕过 WIP 上限）、
 *   重启后运行中卡片降级为 `waiting`（不伪造进程存活）。
 */

import { randomUUID } from 'node:crypto';
import type { EventLogger } from '@kiturone/kapibala';
import {
  PRIORITY_WEIGHT,
  appendHistory,
  buildBoardTaskPrompt,
  clampParallel,
  hasDependencyCycle,
} from './helpers.js';
import { type BoardsStore, isProjectBoardSyncAllowed } from './store.js';
import {
  type Board,
  type BoardActionResult,
  type BoardCard,
  type BoardCardPriority,
  type BoardTodoReadiness,
  type BoardView,
  MAX_CARDS_PER_BOARD,
} from './types.js';

export { buildBoardTaskPrompt };

/** 宿主注入的会话启动与追问桥接（解耦原生会话与外部代理实现）。 */
export interface BoardSessionDispatcher {
  /** 为卡片启动新会话并发送含 `[Board context]` 的首轮任务，返回会话 ID。 */
  startCardSession(input: {
    readonly board: Board;
    readonly card: BoardCard;
    readonly taskPrompt: string;
    readonly useWorktree: boolean;
    readonly agent: string;
  }): Promise<{ readonly sessionId: string }>;
  /** 向卡片已有会话发送打回反馈或追问。 */
  sendToCardSession(input: {
    readonly sessionId: string;
    readonly text: string;
  }): Promise<void>;
}

/** 构造选项。 */
export interface BoardSchedulerOptions {
  readonly store: BoardsStore;
  readonly dispatcher?: BoardSessionDispatcher;
  readonly eventLogger?: EventLogger;
  readonly now?: () => number;
}

/** Boards 四列看板服务端调度器。 */
export class BoardScheduler {
  private readonly store: BoardsStore;
  private readonly dispatcher?: BoardSessionDispatcher;
  private readonly eventLogger?: EventLogger;
  private readonly now: () => number;
  private boards: Board[];
  private cards: BoardCard[];

  constructor(options: BoardSchedulerOptions) {
    this.store = options.store;
    this.dispatcher = options.dispatcher;
    this.eventLogger = options.eventLogger;
    this.now = options.now ?? (() => Date.now());
    const loaded = this.store.load();
    this.boards = [...loaded.boards];
    // 跨重启不伪造存活：将遗留 `running`/`dispatched` 状态降级为 `waiting`。
    this.cards = loaded.cards.map((card) =>
      card.column === 'doing' && (card.runStatus === 'running' || card.runStatus === 'dispatched')
        ? { ...card, runStatus: 'waiting' }
        : card,
    );
  }

  private persist(): void {
    this.store.save({ version: 1, boards: this.boards, cards: this.cards });
  }

  private audit(event: string, fields: Record<string, string | number | boolean>): void {
    void this.eventLogger
      ?.recordAudit({
        level: 'info',
        domain: 'host.boards',
        event,
        sessionId: 'boards',
        fields,
      })
      .catch(() => {});
  }

  /** 计算指定看板当前占用的 WIP 名额（`doing` 列中非 `failed` 的卡片数）。 */
  private countActiveWip(boardId: string): number {
    return this.cards.filter(
      (c) => c.boardId === boardId && c.column === 'doing' && c.runStatus !== 'failed',
    ).length;
  }

  /** 返回尚未进入 `review` / `done` 的未满足依赖卡片列表。 */
  getUnmetDependencies(card: BoardCard): BoardCard[] {
    if (card.dependsOn.length === 0) return [];
    const byId = new Map(this.cards.map((c) => [c.id, c]));
    const unmet: BoardCard[] = [];
    for (const depId of card.dependsOn) {
      const dep = byId.get(depId);
      if (dep && dep.column !== 'review' && dep.column !== 'done') {
        unmet.push(dep);
      }
    }
    return unmet;
  }

  listBoards(): BoardView[] {
    return this.boards.map((board) => this.buildBoardView(board));
  }

  getBoard(boardId: string): BoardView | undefined {
    const board = this.boards.find((b) => b.id === boardId);
    return board ? this.buildBoardView(board) : undefined;
  }

  private buildBoardView(board: Board): BoardView {
    const boardCards = this.cards
      .filter((c) => c.boardId === board.id)
      .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
    const counts = {
      todo: 0,
      doing: 0,
      review: 0,
      done: 0,
      needsYou: 0,
      availableWipSlots: Math.max(0, board.parallel - this.countActiveWip(board.id)),
    };
    for (const card of boardCards) {
      counts[card.column]++;
      if (card.needsYou) counts.needsYou++;
    }
    return { board, cards: boardCards, counts };
  }

  createBoard(input: {
    readonly name: string;
    readonly projectKey: string;
    readonly workspaceRoot: string;
    readonly parallel?: number;
    readonly autoClaim?: boolean;
    readonly defaultWorktree?: boolean;
    readonly defaultAgent?: string;
    readonly syncToProject?: boolean;
  }): BoardActionResult<BoardView> {
    if (input.syncToProject && !isProjectBoardSyncAllowed(input.workspaceRoot)) {
      return {
        ok: false,
        code: 'project_sync_forbidden',
        message: '不允许将主目录或根目录作为项目共享看板同步路径',
      };
    }
    const ts = this.now();
    const board: Board = {
      id: `b_${randomUUID().slice(0, 8)}`,
      name: input.name.trim() || 'Default Board',
      projectKey: input.projectKey,
      workspaceRoot: input.workspaceRoot,
      autoClaim: input.autoClaim === true,
      parallel: clampParallel(input.parallel),
      defaultWorktree: input.defaultWorktree !== false,
      defaultAgent: input.defaultAgent?.trim() || 'native',
      syncToProject: input.syncToProject === true,
      createdAt: ts,
      updatedAt: ts,
    };
    this.boards.push(board);
    this.persist();
    return { ok: true, value: this.buildBoardView(board) };
  }

  updateBoard(
    boardId: string,
    patch: Partial<
      Pick<
        Board,
        'name' | 'autoClaim' | 'parallel' | 'defaultWorktree' | 'defaultAgent' | 'syncToProject'
      >
    >,
  ): BoardActionResult<BoardView> {
    const idx = this.boards.findIndex((b) => b.id === boardId);
    if (idx < 0) return { ok: false, code: 'board_not_found', message: `看板不存在: ${boardId}` };
    const current = this.boards[idx]!;
    if (patch.syncToProject && !isProjectBoardSyncAllowed(current.workspaceRoot)) {
      return {
        ok: false,
        code: 'project_sync_forbidden',
        message: '不允许将主目录或根目录作为项目共享看板同步路径',
      };
    }
    const updated: Board = {
      ...current,
      ...(patch.name !== undefined ? { name: patch.name.trim() || current.name } : {}),
      ...(patch.autoClaim !== undefined ? { autoClaim: patch.autoClaim } : {}),
      ...(patch.parallel !== undefined ? { parallel: clampParallel(patch.parallel) } : {}),
      ...(patch.defaultWorktree !== undefined ? { defaultWorktree: patch.defaultWorktree } : {}),
      ...(patch.defaultAgent !== undefined ? { defaultAgent: patch.defaultAgent } : {}),
      ...(patch.syncToProject !== undefined ? { syncToProject: patch.syncToProject } : {}),
      updatedAt: this.now(),
    };
    this.boards[idx] = updated;
    this.persist();
    return { ok: true, value: this.buildBoardView(updated) };
  }

  deleteBoard(boardId: string): boolean {
    const before = this.boards.length;
    this.boards = this.boards.filter((b) => b.id !== boardId);
    if (this.boards.length === before) return false;
    this.cards = this.cards.filter((c) => c.boardId !== boardId);
    this.persist();
    return true;
  }

  /** 新增卡片：默认落入 `todo` 列的 `draft` 草稿态，防止误触发自动派发。 */
  createCard(input: {
    readonly boardId: string;
    readonly title: string;
    readonly body?: string;
    readonly readiness?: BoardTodoReadiness;
    readonly priority?: BoardCardPriority;
    readonly tags?: readonly string[];
    readonly dependsOn?: readonly string[];
    readonly agent?: string;
    readonly useWorktree?: boolean;
  }): BoardActionResult<BoardCard> {
    const board = this.boards.find((b) => b.id === input.boardId);
    if (!board)
      return { ok: false, code: 'board_not_found', message: `看板不存在: ${input.boardId}` };
    const boardCards = this.cards.filter((c) => c.boardId === board.id);
    if (boardCards.length >= MAX_CARDS_PER_BOARD) {
      return {
        ok: false,
        code: 'wip_full',
        message: `单板卡片数量已达上限 ${MAX_CARDS_PER_BOARD}`,
      };
    }
    const ts = this.now();
    const validDeps = (input.dependsOn ?? []).filter((id) =>
      boardCards.some((existing) => existing.id === id),
    );
    const card: BoardCard = {
      id: `c_${randomUUID().slice(0, 8)}`,
      boardId: board.id,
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
    this.cards.push(card);
    this.persist();
    return { ok: true, value: card };
  }

  /** 更新卡片元数据（标题、正文、草稿/待认领状态、优先级、依赖等）。 */
  updateCard(
    cardId: string,
    patch: Partial<
      Pick<
        BoardCard,
        | 'title'
        | 'body'
        | 'readiness'
        | 'priority'
        | 'tags'
        | 'dependsOn'
        | 'agent'
        | 'useWorktree'
        | 'order'
      >
    >,
  ): BoardActionResult<BoardCard> {
    const idx = this.cards.findIndex((c) => c.id === cardId);
    if (idx < 0) return { ok: false, code: 'card_not_found', message: `卡片不存在: ${cardId}` };
    const current = this.cards[idx]!;
    const filteredDeps =
      patch.dependsOn !== undefined
        ? [...new Set(patch.dependsOn.filter((dep) => dep !== cardId))]
        : undefined;
    if (filteredDeps && hasDependencyCycle(this.cards, cardId, filteredDeps)) {
      return {
        ok: false,
        code: 'blocked_by_dependency',
        message: '检测到循环依赖（A → B → A），已拒绝保存',
      };
    }
    const updated: BoardCard = {
      ...current,
      ...(patch.title !== undefined ? { title: patch.title.trim() || current.title } : {}),
      ...(patch.body !== undefined ? { body: patch.body } : {}),
      ...(patch.readiness !== undefined ? { readiness: patch.readiness } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
      ...(filteredDeps !== undefined ? { dependsOn: filteredDeps } : {}),
      ...(patch.agent !== undefined ? { agent: patch.agent } : {}),
      ...(patch.useWorktree !== undefined ? { useWorktree: patch.useWorktree } : {}),
      ...(patch.order !== undefined ? { order: patch.order } : {}),
      updatedAt: this.now(),
    };
    this.cards[idx] = updated;
    this.persist();
    return { ok: true, value: updated };
  }

  /** 删除卡片并自动清理其他卡片对它的 `dependsOn` 引用，避免永久死锁。 */
  deleteCard(cardId: string): boolean {
    const before = this.cards.length;
    this.cards = this.cards
      .filter((c) => c.id !== cardId)
      .map((c) =>
        c.dependsOn.includes(cardId)
          ? { ...c, dependsOn: c.dependsOn.filter((dep) => dep !== cardId), updatedAt: this.now() }
          : c,
      );
    if (this.cards.length === before) return false;
    this.persist();
    return true;
  }

  /** 认领并启动卡片（受草稿护栏、依赖闸门、WIP 上限约束）。 */
  async claimCard(
    cardId: string,
    options?: { readonly allowDraftManual?: boolean },
  ): Promise<BoardActionResult<BoardCard>> {
    const idx = this.cards.findIndex((c) => c.id === cardId);
    if (idx < 0) return { ok: false, code: 'card_not_found', message: `卡片不存在: ${cardId}` };
    const card = this.cards[idx]!;
    const board = this.boards.find((b) => b.id === card.boardId);
    if (!board)
      return { ok: false, code: 'board_not_found', message: `看板不存在: ${card.boardId}` };

    if (card.column === 'todo' && card.readiness === 'draft' && !options?.allowDraftManual) {
      this.audit('board.card_rejected', {
        boardId: board.id,
        cardId: card.id,
        reason: 'draft_locked',
        wipCount: this.countActiveWip(board.id),
      });
      return { ok: false, code: 'draft_locked', message: '卡片处于草稿状态，请先标记为待认领' };
    }
    const unmet = this.getUnmetDependencies(card);
    if (unmet.length > 0) {
      this.audit('board.card_rejected', {
        boardId: board.id,
        cardId: card.id,
        reason: 'blocked_by_dependency',
        wipCount: this.countActiveWip(board.id),
      });
      return {
        ok: false,
        code: 'blocked_by_dependency',
        message: `等待前置依赖进入待验收: ${unmet.map((d) => d.title).join(', ')}`,
      };
    }
    const activeWip = this.countActiveWip(board.id);
    if (card.column !== 'doing' && activeWip >= board.parallel) {
      this.audit('board.card_rejected', {
        boardId: board.id,
        cardId: card.id,
        reason: 'wip_full',
        wipCount: activeWip,
      });
      return {
        ok: false,
        code: 'wip_full',
        message: `进行中名额已满 (${activeWip}/${board.parallel})`,
      };
    }

    const ts = this.now();
    const useWorktree = card.useWorktree ?? board.defaultWorktree;
    const agent = card.agent ?? board.defaultAgent;
    const otherOpen = this.cards.filter(
      (c) => c.boardId === board.id && c.id !== card.id && c.column !== 'done',
    );
    const taskPrompt = buildBoardTaskPrompt(board, card, otherOpen);

    try {
      const started = this.dispatcher
        ? await this.dispatcher.startCardSession({ board, card, taskPrompt, useWorktree, agent })
        : { sessionId: card.sessionId ?? `session_${card.id}` };
      const next: BoardCard = {
        ...card,
        column: 'doing',
        readiness: 'ready',
        sessionId: started.sessionId,
        runStatus: 'running',
        needsYou: false,
        error: undefined,
        startedAt: card.startedAt ?? ts,
        updatedAt: ts,
        history: appendHistory(card.history, {
          at: ts,
          event: 'started',
          from: card.column,
          to: 'doing',
        }),
      };
      this.cards[idx] = next;
      this.persist();
      this.audit('board.card_dispatched', {
        boardId: board.id,
        cardId: card.id,
        reason: 'claimed',
        wipCount: this.countActiveWip(board.id),
      });
      return { ok: true, value: next };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failed: BoardCard = {
        ...card,
        column: 'todo',
        runStatus: 'failed',
        needsYou: true,
        error: message,
        updatedAt: ts,
        history: appendHistory(card.history, { at: ts, event: 'error', note: message }),
      };
      this.cards[idx] = failed;
      this.persist();
      return { ok: false, code: 'invalid_column', message };
    }
  }

  /** 将进行中的卡片提交到 `review` 待验收列并释放 WIP 名额。 */
  submitCardForReview(cardId: string, lastReply: string): BoardActionResult<BoardCard> {
    const idx = this.cards.findIndex((c) => c.id === cardId);
    if (idx < 0) return { ok: false, code: 'card_not_found', message: `卡片不存在: ${cardId}` };
    const card = this.cards[idx]!;
    const ts = this.now();
    const next: BoardCard = {
      ...card,
      column: 'review',
      runStatus: 'idle',
      needsYou: false,
      lastReply: lastReply.trim().slice(0, 2000),
      updatedAt: ts,
      history: appendHistory(card.history, {
        at: ts,
        event: 'submitted',
        from: card.column,
        to: 'review',
      }),
    };
    this.cards[idx] = next;
    this.persist();
    return { ok: true, value: next };
  }

  /** 标记关联会话等待人工介入（待审批/报错），保持在 `doing` 并置 `needsYou: true`。 */
  markCardNeedsYou(cardId: string, note?: string): BoardActionResult<BoardCard> {
    const idx = this.cards.findIndex((c) => c.id === cardId);
    if (idx < 0) return { ok: false, code: 'card_not_found', message: `卡片不存在: ${cardId}` };
    const card = this.cards[idx]!;
    const updated: BoardCard = {
      ...card,
      needsYou: true,
      runStatus: 'waiting',
      ...(note ? { error: note } : {}),
      updatedAt: this.now(),
    };
    this.cards[idx] = updated;
    this.persist();
    return { ok: true, value: updated };
  }

  /**
   * 打回待验收卡片：将用户反馈发往原会话并退回 `doing` 列继续修正。
   * 设计取舍：人工打回允许临时超 WIP 以免阻塞返工闭环；若原会话投递失败则保留在原列并记录错误。
   */
  async rejectReviewCard(cardId: string, feedback: string): Promise<BoardActionResult<BoardCard>> {
    const idx = this.cards.findIndex((c) => c.id === cardId);
    if (idx < 0) return { ok: false, code: 'card_not_found', message: `卡片不存在: ${cardId}` };
    const card = this.cards[idx]!;
    const text = feedback.trim();
    const ts = this.now();
    if (card.sessionId && this.dispatcher) {
      try {
        await this.dispatcher.sendToCardSession({
          sessionId: card.sessionId,
          text: text || '请根据验收反馈继续修正并重新提交。',
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const failed: BoardCard = {
          ...card,
          needsYou: true,
          error: message,
          updatedAt: ts,
          history: appendHistory(card.history, { at: ts, event: 'error', note: message }),
        };
        this.cards[idx] = failed;
        this.persist();
        return { ok: false, code: 'invalid_column', message };
      }
    }
    const next: BoardCard = {
      ...card,
      column: 'doing',
      runStatus: 'running',
      needsYou: false,
      error: undefined,
      updatedAt: ts,
      history: appendHistory(card.history, {
        at: ts,
        event: 'rejected',
        from: card.column,
        to: 'doing',
        note: text.slice(0, 200),
      }),
    };
    this.cards[idx] = next;
    this.persist();
    return { ok: true, value: next };
  }

  /** 人工验收通过：迁入 `done` 完成列。 */
  acceptCard(cardId: string): BoardActionResult<BoardCard> {
    const idx = this.cards.findIndex((c) => c.id === cardId);
    if (idx < 0) return { ok: false, code: 'card_not_found', message: `卡片不存在: ${cardId}` };
    const card = this.cards[idx]!;
    const ts = this.now();
    const next: BoardCard = {
      ...card,
      column: 'done',
      runStatus: 'idle',
      needsYou: false,
      finishedAt: ts,
      updatedAt: ts,
      history: appendHistory(card.history, {
        at: ts,
        event: 'moved',
        from: card.column,
        to: 'done',
      }),
    };
    this.cards[idx] = next;
    this.persist();
    return { ok: true, value: next };
  }

  /**
   * 自动认领步进：仅当看板 `autoClaim === true` 且存在剩余 WIP 名额时，
   * 一次至多派发 1 条最高优先级、非 `draft`、无未满足依赖、未曾失败阻塞的 `ready` 卡片。
   */
  async tickAutoClaim(boardId: string): Promise<BoardCard | undefined> {
    const board = this.boards.find((b) => b.id === boardId);
    if (!board || !board.autoClaim) return undefined;
    if (this.countActiveWip(board.id) >= board.parallel) return undefined;
    const candidates = this.cards
      .filter(
        (c) =>
          c.boardId === board.id &&
          c.column === 'todo' &&
          c.readiness === 'ready' &&
          c.runStatus !== 'failed' &&
          this.getUnmetDependencies(c).length === 0,
      )
      .sort(
        (a, b) =>
          PRIORITY_WEIGHT[a.priority] - PRIORITY_WEIGHT[b.priority] ||
          a.order - b.order ||
          a.createdAt - b.createdAt,
      );
    const next = candidates[0];
    if (!next) return undefined;
    const claimed = await this.claimCard(next.id);
    return claimed.ok ? claimed.value : undefined;
  }
}
