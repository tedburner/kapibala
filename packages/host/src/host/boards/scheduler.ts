import type { BoardSchedulerOptions, BoardSessionDispatcher } from './types.js';
export type { BoardSessionDispatcher, BoardSchedulerOptions } from './types.js';
import { randomUUID } from 'node:crypto';
import type { EventLogger } from '@kiturone/kapibala';
import { redactCommonSecrets } from '../redaction.js';
import {
  PRIORITY_WEIGHT,
  appendHistory,
  applyBoardCardPatch,
  applyBoardPatch,
  buildBoardTaskPrompt,
  buildBoardView,
  buildNewBoardCard,
  clampParallel,
  countActiveWip,
  hasDependencyCycle,
  recoverCards,
  unmetDependencies,
} from './helpers.js';
import { type BoardsStore, isProjectBoardSyncAllowed } from './store.js';
import {
  type SwarmProjection,
  assertSwarmDependencies,
  projectSwarmCard,
  reopenSwarmCard,
} from './swarm.js';
import {
  type Board,
  type BoardActionResult,
  type BoardCard,
  type BoardCardPatch,
  type BoardCardPriority,
  type BoardTodoReadiness,
  type BoardView,
  MAX_CARDS_PER_BOARD,
} from './types.js';
import { requiresV3, requiresV4 } from './v3.js';
export { buildBoardTaskPrompt };
const ledgerVersions = new WeakMap<BoardScheduler, 1 | 2 | 3 | 4>();
/** Boards 四列看板服务端调度器。 */
export class BoardScheduler {
  private readonly store: BoardsStore;
  private readonly dispatcher?: BoardSessionDispatcher;
  private readonly eventLogger?: EventLogger;
  private readonly now: () => number;
  private boards: Board[] = [];
  private cards: BoardCard[] = [];
  private readonly onChange?: () => void;
  constructor(options: BoardSchedulerOptions) {
    this.store = options.store;
    this.dispatcher = options.dispatcher;
    this.eventLogger = options.eventLogger;
    this.now = options.now ?? Date.now;
    this.onChange = options.onChange;
    this.refresh();
  }
  /** 读前刷新原子快照。打开另一个会话不能把仍然存活的派发重置。 */
  private refresh() {
    const loaded = this.store.load();
    ledgerVersions.set(this, loaded.version);
    this.boards = [...loaded.boards];
    this.cards = recoverCards(loaded);
  }
  private mutate<T>(fn: () => T): T {
    return this.store.transaction(() => {
      this.refresh();
      return fn();
    });
  }
  private persist() {
    this.store.commit({
      version: ledgerVersions.get(this) ?? 1,
      boards: this.boards,
      cards: this.cards,
    });
    if (this.onChange) queueMicrotask(this.onChange);
  }
  private audit(event: string, fields: Record<string, string | number | boolean>): void {
    void this.eventLogger
      ?.recordAudit({ level: 'info', domain: 'host.boards', event, sessionId: 'boards', fields })
      .catch(() => {});
  }

  /** 返回尚未进入 `review` / `done` 的未满足依赖卡片列表。 */
  getUnmetDependencies(card: BoardCard) {
    return unmetDependencies(this.cards, card);
  }

  /** 与普通派发共用锁和并发检查，成员不额外占用根卡名额。 */
  syncSwarm(update: SwarmProjection) {
    this.mutate(() => {
      const idx = this.cards.findIndex((card) => card.id === update.cardId);
      const card = this.cards[idx];
      if (!card && update.status === 'cancelled') return;
      const board = this.boards.find((b) => b.id === card?.boardId);
      if (!card || !board || board.projectKey !== update.projectKey) throw new Error('STALE_CARD');
      if (card.freezeState?.freezing || requiresV3(card) || requiresV4(card))
        throw Error('BOARD_BINDING_REQUIRED');
      if (update.reserve && !card.swarmRunId) {
        if (countActiveWip(this.cards, board.id) >= board.parallel)
          throw new Error('SWARM_WIP_FULL');
        assertSwarmDependencies(this.cards, card);
      }
      const next = projectSwarmCard(card, update, this.now());
      if (card !== next) {
        this.cards[idx] = next;
        this.persist();
      }
    });
  }

  listBoards(): BoardView[] {
    this.refresh();
    return this.boards.map((board) => this.buildBoardView(board));
  }

  getBoard(boardId: string): BoardView | undefined {
    this.refresh();
    const board = this.boards.find((b) => b.id === boardId);
    return board ? this.buildBoardView(board) : undefined;
  }

  private buildBoardView(board: Board) {
    return buildBoardView(this.cards, board);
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
    return this.mutate<BoardActionResult<BoardView>>(() => {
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
    });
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
    return this.mutate<BoardActionResult<BoardView>>(() => {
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
      const updated = applyBoardPatch(current, patch, this.now());
      this.boards[idx] = updated;
      this.persist();
      return { ok: true, value: this.buildBoardView(updated) };
    });
  }

  deleteBoard(boardId: string): boolean {
    return this.mutate<boolean>(() => {
      if (
        this.cards.some(
          (c) =>
            c.boardId === boardId &&
            (requiresV3(c) || c.freezeState?.freezing || (c.swarmRunId && c.column === 'doing')),
        )
      )
        return false;
      const before = this.boards.length;
      this.boards = this.boards.filter((b) => b.id !== boardId);
      if (this.boards.length === before) return false;
      this.cards = this.cards.filter((c) => c.boardId !== boardId);
      this.persist();
      return true;
    });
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
    return this.mutate<BoardActionResult<BoardCard>>(() => {
      const board = this.boards.find((b) => b.id === input.boardId);
      if (!board)
        return { ok: false, code: 'board_not_found', message: `看板不存在: ${input.boardId}` };
      const boardCards = this.cards.filter((c) => c.boardId === board.id);
      if (boardCards.length >= MAX_CARDS_PER_BOARD)
        return {
          ok: false,
          code: 'wip_full',
          message: `单板卡片数量已达上限 ${MAX_CARDS_PER_BOARD}`,
        };
      const card = buildNewBoardCard(
        board.id,
        boardCards,
        `c_${randomUUID().slice(0, 8)}`,
        this.now(),
        input,
      );
      this.cards.push(card);
      this.persist();
      return { ok: true, value: card };
    });
  }

  /** 更新卡片元数据（标题、正文、草稿/待认领状态、优先级、依赖等）。 */
  updateCard(cardId: string, patch: BoardCardPatch): BoardActionResult<BoardCard> {
    return this.mutate<BoardActionResult<BoardCard>>(() => {
      const idx = this.cards.findIndex((c) => c.id === cardId);
      if (idx < 0) return { ok: false, code: 'card_not_found', message: `卡片不存在: ${cardId}` };
      const current = this.cards[idx]!;
      if (requiresV3(current) || current.freezeState?.freezing)
        return { ok: false, code: 'dispatch_unavailable', message: '请从负责人入口编辑' };
      const filteredDeps =
        patch.dependsOn !== undefined
          ? [...new Set(patch.dependsOn.filter((dep) => dep !== cardId))]
          : undefined;
      if (filteredDeps && hasDependencyCycle(this.cards, cardId, filteredDeps))
        return {
          ok: false,
          code: 'blocked_by_dependency',
          message: '检测到循环依赖（A → B → A），已拒绝保存',
        };
      if (current.column !== 'todo')
        return { ok: false, code: 'invalid_column', message: '只能更新待办卡片' };
      const updated = applyBoardCardPatch(current, patch, filteredDeps, this.now());
      this.cards[idx] = updated;
      this.persist();
      return { ok: true, value: updated };
    });
  }
  /** 删除卡片并自动清理其他卡片对它的 `dependsOn` 引用，避免永久死锁。 */
  deleteCard(cardId: string): boolean {
    return this.mutate<boolean>(() => {
      if (
        this.cards.some(
          (c) =>
            c.id === cardId &&
            (requiresV3(c) || c.freezeState?.freezing || (c.swarmRunId && c.column === 'doing')),
        )
      )
        return false;
      const before = this.cards.length;
      this.cards = this.cards
        .filter((c) => c.id !== cardId)
        .map((c) =>
          c.dependsOn.includes(cardId)
            ? {
                ...c,
                dependsOn: c.dependsOn.filter((dep) => dep !== cardId),
                updatedAt: this.now(),
              }
            : c,
        );
      if (this.cards.length === before) return false;
      this.persist();
      return true;
    });
  }

  /** 认领并启动卡片（受草稿护栏、依赖闸门、WIP 上限约束）。 */
  async claimCard(
    cardId: string,
    options?: { readonly allowDraftManual?: boolean },
  ): Promise<BoardActionResult<BoardCard>> {
    return this.dispatch(cardId, options?.allowDraftManual === true);
  }

  /** 先预留名额再离开锁，异步完成后按派发身份确认，避免复用已经失效的数组下标。 */
  private async dispatch(
    cardId: string,
    manual: boolean,
    feedback?: string,
  ): Promise<BoardActionResult<BoardCard>> {
    const dispatchId = randomUUID();
    const retry = feedback !== undefined;
    const reserved = this.mutate<
      BoardActionResult<{ board: Board; card: BoardCard; taskPrompt: string }>
    >(() => {
      const idx = this.cards.findIndex((c) => c.id === cardId);
      const card = this.cards[idx];
      if (!card) return { ok: false, code: 'card_not_found', message: '卡片不存在' };
      const board = this.boards.find((b) => b.id === card.boardId);
      if (!board) return { ok: false, code: 'board_not_found', message: '看板不存在' };
      const wipCount = countActiveWip(this.cards, board.id);
      const reject = (code: import('./types.js').BoardRejectCode, message: string) => {
        this.audit('board.card_rejected', { boardId: board.id, cardId, reason: code, wipCount });
        return { ok: false as const, code, message };
      };
      if (card.swarmRunId) return reject('dispatch_unavailable', '请从原蜂群会话处理');
      if (card.freezeState?.freezing) return reject('dispatch_unavailable', '卡片正在改派冻结中');
      if (requiresV3(card) || requiresV4(card))
        return reject('dispatch_unavailable', '请从负责人入口派发');
      if (card.column !== (retry ? 'review' : 'todo'))
        return reject('invalid_column', '卡片状态已变化');
      if (!retry && card.readiness === 'draft' && !manual)
        return reject('draft_locked', '请先标记待认领');
      if (this.getUnmetDependencies(card).length)
        return reject('blocked_by_dependency', '请先完成前置卡片');
      if (wipCount >= board.parallel) return reject('wip_full', '进行中名额已满');
      if (!this.dispatcher || (retry && !card.sessionId))
        return reject('dispatch_unavailable', '未连接可用会话派发器');
      const others = this.cards.filter(
        (c) =>
          c.boardId === board.id &&
          c.id !== cardId &&
          c.column !== 'done' &&
          c.readiness !== 'draft',
      );
      this.cards[idx] = {
        ...card,
        dispatchId,
        ownerPid: process.pid,
        column: 'doing',
        runStatus: 'dispatched',
        updatedAt: this.now(),
      };
      this.persist();
      return {
        ok: true,
        value: { board, card, taskPrompt: buildBoardTaskPrompt(board, card, others) },
      };
    });
    if (!reserved.ok) return reserved;
    const { board, card, taskPrompt } = reserved.value;
    let sessionId = card.sessionId;
    let failed = false;
    try {
      if (retry)
        await this.dispatcher!.sendToCardSession({
          board,
          sessionId: sessionId!,
          text: feedback.trim() || '请按验收意见修改。',
        });
      else
        sessionId = (
          await this.dispatcher!.startCardSession({
            board,
            card,
            taskPrompt,
            useWorktree: card.useWorktree ?? board.defaultWorktree,
            agent: card.agent ?? board.defaultAgent,
          })
        ).sessionId;
      if (!sessionId) failed = true;
    } catch {
      failed = true;
    }
    let accepted = false;
    try {
      const result = this.mutate<BoardActionResult<BoardCard>>(() => {
        const i = this.cards.findIndex((c) => c.id === cardId && c.dispatchId === dispatchId);
        const current = this.cards[i];
        if (!current || current.freezeState?.freezing)
          return { ok: false, code: 'card_not_found', message: '原派发已失效' };
        const at = this.now();
        const message = '派发失败，请检查工作树和会话配置';
        const next: BoardCard = failed
          ? {
              ...current,
              column: card.column,
              runStatus: 'failed',
              dispatchId: undefined,
              needsYou: true,
              error: message,
              updatedAt: at,
              history: appendHistory(current.history, { at, event: 'error', note: message }),
            }
          : {
              ...current,
              column: 'doing',
              readiness: 'ready',
              sessionId,
              runStatus: 'running',
              needsYou: false,
              error: undefined,
              startedAt: card.startedAt ?? at,
              updatedAt: at,
              history: appendHistory(current.history, {
                at,
                event: retry ? 'rejected' : 'started',
                from: card.column,
                to: 'doing',
                note: feedback ? redactCommonSecrets(feedback).slice(0, 200) : undefined,
              }),
            };
        this.cards[i] = next;
        this.persist();
        const fields = {
          boardId: board.id,
          cardId,
          reason: failed ? 'failed' : 'claimed',
          wipCount: countActiveWip(this.cards, board.id),
        };
        if (failed) this.audit('board.card_rejected', fields);
        else this.audit('board.card_dispatched', fields);
        return failed
          ? { ok: false, code: 'dispatch_unavailable', message }
          : { ok: true, value: next };
      });
      accepted = result.ok;
      return result;
    } finally {
      if (sessionId && !failed) this.dispatcher?.committed?.(sessionId, cardId, accepted);
    }
  }

  /** 将进行中的卡片提交到 `review` 待验收列并释放 WIP 名额。 */
  submitCardForReview(
    cardId: string,
    lastReply: string,
    sessionId?: string,
  ): BoardActionResult<BoardCard> {
    return this.mutate<BoardActionResult<BoardCard>>(() => {
      const idx = this.cards.findIndex((c) => c.id === cardId);
      if (idx < 0) return { ok: false, code: 'card_not_found', message: `卡片不存在: ${cardId}` };
      const card = this.cards[idx]!;
      if (
        card.column !== 'doing' ||
        requiresV3(card) ||
        card.freezeState?.freezing ||
        card.swarmRunId ||
        !card.sessionId ||
        card.runStatus === 'dispatched' ||
        sessionId !== card.sessionId
      )
        return { ok: false, code: 'invalid_column', message: '当前会话或卡片状态不允许此操作' };
      const ts = this.now();
      const next: BoardCard = {
        ...card,
        column: 'review',
        runStatus: 'idle',
        needsYou: false,
        lastReply: redactCommonSecrets(lastReply.trim()).slice(0, 2000),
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
    });
  }

  /** 标记关联会话等待人工介入（待审批/报错），保持在 `doing` 并置 `needsYou: true`。 */
  markCardNeedsYou(cardId: string, note?: string): BoardActionResult<BoardCard> {
    return this.mutate<BoardActionResult<BoardCard>>(() => {
      const idx = this.cards.findIndex((c) => c.id === cardId);
      if (idx < 0) return { ok: false, code: 'card_not_found', message: `卡片不存在: ${cardId}` };
      const card = this.cards[idx]!;
      if (card.column !== 'doing' || card.freezeState?.freezing)
        return { ok: false, code: 'invalid_column', message: '当前会话或卡片状态不允许此操作' };
      const updated: BoardCard = {
        ...card,
        needsYou: true,
        runStatus: 'waiting',
        ...(note ? { error: redactCommonSecrets(note).slice(0, 512) } : {}),
        updatedAt: this.now(),
      };
      this.cards[idx] = updated;
      this.persist();
      return { ok: true, value: updated };
    });
  }
  /** 只有原会话收到反馈才返回运行状态；投递失败保留验收列。 */
  async rejectReviewCard(cardId: string, feedback: string) {
    return this.dispatch(cardId, false, feedback);
  }
  /** 将待验收的蜂群根卡打回待办并记录反馈与原运行关联，供原蜂群会话创建待确认后继计划。 */
  reopenSwarmReviewCard(
    cardId: string,
    projectKey: string,
    feedback: string,
  ): BoardActionResult<{ card: BoardCard; previousRunId: string }> {
    return this.mutate<BoardActionResult<{ card: BoardCard; previousRunId: string }>>(() => {
      const idx = this.cards.findIndex((c) => c.id === cardId);
      if (idx < 0) return { ok: false, code: 'card_not_found', message: `卡片不存在: ${cardId}` };
      const card = this.cards[idx]!;
      const board = this.boards.find((b) => b.id === card.boardId);
      if (!board || board.projectKey !== projectKey)
        return { ok: false, code: 'board_not_found', message: '看板不存在或不属于当前项目' };
      if (card.column !== 'review' || !card.swarmRunId || card.freezeState?.freezing)
        return { ok: false, code: 'invalid_column', message: '仅待验收的蜂群根卡支持返工打回' };
      const reopened = reopenSwarmCard(card, feedback, this.now());
      this.cards[idx] = reopened.card;
      this.persist();
      this.audit('board.card_rejected', {
        boardId: board.id,
        cardId,
        reason: 'swarm_rework',
        wipCount: countActiveWip(this.cards, board.id),
      });
      return { ok: true, value: reopened };
    });
  }

  /** 人工验收通过：迁入 `done` 完成列。 */
  acceptCard(cardId: string): BoardActionResult<BoardCard> {
    return this.mutate<BoardActionResult<BoardCard>>(() => {
      const idx = this.cards.findIndex((c) => c.id === cardId);
      if (idx < 0) return { ok: false, code: 'card_not_found', message: `卡片不存在: ${cardId}` };
      const card = this.cards[idx]!;
      if (card.column !== 'review' || card.freezeState?.freezing)
        return { ok: false, code: 'invalid_column', message: '当前会话或卡片状态不允许此操作' };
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
    });
  }

  /** 在剩余 WIP 内按优先级派发一条可由普通执行器认领的就绪卡。 */
  async tickAutoClaim(boardId: string): Promise<BoardCard | undefined> {
    this.refresh();
    const board = this.boards.find((b) => b.id === boardId);
    if (!board || !board.autoClaim) return undefined;
    if (countActiveWip(this.cards, board.id) >= board.parallel) return undefined;
    const candidates = this.cards
      .filter(
        (c) =>
          c.boardId === board.id &&
          c.column === 'todo' &&
          c.readiness === 'ready' &&
          !requiresV3(c) &&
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
