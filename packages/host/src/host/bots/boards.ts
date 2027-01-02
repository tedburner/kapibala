import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { buildNewBoardCard } from '../boards/helpers.js';
import { planSharedImport } from '../boards/shared.js';
import { BoardsStore } from '../boards/store.js';
import { type BoardCard, MAX_CARDS_PER_BOARD } from '../boards/types.js';
import { loadBot } from './identity.js';
import type { BotStore } from './store.js';
import type { BotInboxItem } from './types.js';

type Origin = Pick<BotInboxItem, 'projectKey' | 'botId' | 'sourceKey'>;
function match(cards: readonly BoardCard[], origin: Origin) {
  return cards.find(
    (c) =>
      c.sourceKey === origin.sourceKey &&
      c.column !== 'done' &&
      ((c.assignee?.kind === 'bot' && c.assignee.botId === origin.botId) ||
        (Boolean(c.sourceInboxItemId) && c.assignee?.kind === 'team')),
  );
}

/**
 * 按物理规范路径比对工作区根目录，兼容 macOS `/var` 符号链接与 Windows 8.3 短路径。
 * 任一路径不存在或无法解析时返回 `false`，不回退到词法拼接以维持信任边界。
 */
export function sameWorkspaceRoot(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return fs.realpathSync.native(a) === fs.realpathSync.native(b);
  } catch {
    return false;
  }
}

/** 调用时已持有 Bot 锁，项目锁内只读写本地账本，绝不等待异步执行。 */
export class BotBoards {
  constructor(
    private readonly homeDirectory: string,
    private readonly root: (key: string) => string | undefined,
    private readonly bots: BotStore,
  ) {}
  private store(projectKey: string) {
    const root = this.root(projectKey);
    if (!root) throw Error('BOT_PROJECT_DENIED');
    return { root, store: new BoardsStore({ homeDirectory: this.homeDirectory, projectKey }) };
  }
  active(origin: Origin) {
    const { store } = this.store(origin.projectKey);
    return store.transaction(() => match(store.load().cards, origin)?.id);
  }
  assigned(projectKey: string, botId: string) {
    const { store, root } = this.store(projectKey);
    const ledger = store.load();
    const boards = new Set(
      ledger.boards
        .filter((b) => sameWorkspaceRoot(b.workspaceRoot, root) && b.projectKey === projectKey)
        .map((b) => b.id),
    );
    return ledger.cards
      .filter(
        (c) =>
          boards.has(c.boardId) &&
          c.assignee?.kind === 'bot' &&
          c.assignee.botId === botId &&
          c.column !== 'done',
      )
      .map(({ id, title, column, updatedAt }) => ({ id, title, column, updatedAt }));
  }
  list(projectKey: string) {
    const { store, root } = this.store(projectKey);
    const ledger = store.load();
    return ledger.boards
      .filter((b) => b.projectKey === projectKey && sameWorkspaceRoot(b.workspaceRoot, root))
      .map((b) => ({
        id: b.id,
        name: b.name,
        cards: ledger.cards
          .filter((c) => c.boardId === b.id)
          .map(({ id, title, updatedAt, column, bindingState, assigneeLabel, readiness }) => ({
            id,
            title,
            updatedAt,
            column,
            bindingState: bindingState === 'unbound_bot' ? 'unbound_bot' : undefined,
            assigneeLabel,
            readiness,
          })),
      }));
  }
  preview(projectKey: string) {
    const { store, root } = this.store(projectKey);
    return store.transaction(() => planSharedImport(root, projectKey, store.load()).preview);
  }
  importShared(op: string, projectKey: string, digest: string) {
    const { store, root } = this.store(projectKey);
    return this.bots.change(op, { kind: 'importBoards', projectKey, digest }, () =>
      store.transaction(() => {
        const plan = planSharedImport(root, projectKey, store.load());
        if (plan.preview.digest !== digest) throw Error('BOARD_PREVIEW_STALE');
        if (plan.preview.conflicts.length) throw Error('BOARD_IMPORT_CONFLICT');
        if (plan.changed) store.commit(plan.ledger);
        return { added: plan.preview.added.length, updated: plan.preview.updated.length };
      }),
    );
  }
  /** 仅允许本机拥有者将待办卡交给当前拥有项目授权的活动身份。 */
  rebind(op: string, projectKey: string, cardId: string, updatedAt: number, botId: string) {
    const { store, root } = this.store(projectKey);
    return this.bots.change(op, { kind: 'rebind', projectKey, cardId, updatedAt, botId }, (tx) => {
      const p = loadBot(tx, botId);
      if (p.status !== 'active' || !p.allowedProjectKeys.includes(projectKey))
        throw Error('BOT_PROJECT_DENIED');
      return store.transaction(() => {
        const ledger = store.load();
        const c = ledger.cards.find((c) => c.id === cardId);
        if (
          !c ||
          c.updatedAt !== updatedAt ||
          c.column !== 'todo' ||
          c.dispatchId ||
          c.sessionId ||
          c.swarmRunId ||
          c.bindingState === 'unbound_team' ||
          c.assignee?.kind === 'team' ||
          c.freezeState?.freezing ||
          !ledger.boards.some(
            (b) =>
              b.id === c.boardId &&
              b.projectKey === projectKey &&
              sameWorkspaceRoot(b.workspaceRoot, root),
          )
        )
          throw Error('STALE_CARD');
        const next: BoardCard = {
          ...c,
          agent: undefined,
          bindingState: undefined,
          assignee: { kind: 'bot', botId },
          assigneeLabel: p.name,
          readiness: 'draft',
          updatedAt: Math.max(updatedAt + 1, Date.now()),
        };
        store.commit({ ...ledger, cards: ledger.cards.map((x) => (x === c ? next : x)) });
        return { cardId, updatedAt: next.updatedAt };
      });
    });
  }
  /** 项目锁内二次去重。若建卡落盘后宿主退出，同一来源重试只补回外键。 */
  draft(item: BotInboxItem, boardId: string, label: string) {
    const { store, root } = this.store(item.projectKey);
    return store.transaction(() => {
      const ledger = store.load();
      const board = ledger.boards.find(
        (b) =>
          b.id === boardId &&
          b.projectKey === item.projectKey &&
          sameWorkspaceRoot(b.workspaceRoot, root),
      );
      if (!board) throw Error('BOARD_NOT_FOUND');
      const existing = match(ledger.cards, item);
      if (existing) {
        if (existing.boardId !== boardId) throw Error('BOARD_SOURCE_CONFLICT');
        return existing.id;
      }
      const cards = ledger.cards.filter((c) => c.boardId === boardId);
      if (cards.length >= MAX_CARDS_PER_BOARD) throw Error('BOARD_FULL');
      const card: BoardCard = {
        ...buildNewBoardCard(boardId, cards, `c_${randomUUID()}`, Date.now(), {
          title: item.title,
        }),
        assignee: { kind: 'bot', botId: item.botId },
        assigneeLabel: label,
        sourceInboxItemId: item.itemId,
        sourceKey: item.sourceKey,
        executionSpec: item.suggestedExecution ?? { kind: 'single' },
      };
      store.commit({ ...ledger, cards: [...ledger.cards, card] });
      return card.id;
    });
  }
}
