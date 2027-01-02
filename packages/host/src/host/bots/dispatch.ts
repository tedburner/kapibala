import { createHash } from 'node:crypto';
import { countActiveWip } from '../boards/helpers.js';
import { BoardsStore } from '../boards/store.js';
import type { BoardCard } from '../boards/types.js';
import { sameWorkspaceRoot } from './boards.js';
import { loadBot } from './identity.js';
import type { BotStore } from './store.js';
import type { BotRequest, BotTriggerRouter } from './trigger-router.js';

function prompt(c: BoardCard) {
  return [c.title, c.body].filter(Boolean).join('\n\n');
}
/** 受管派发与普通调度共用项目锁，锁内预占 WIP，离锁后才允许模型执行。 */
export class BotDispatch {
  constructor(
    private readonly homeDirectory: string,
    private readonly bots: BotStore,
    private readonly root: (key: string) => string | undefined,
  ) {}
  private project(projectKey: string) {
    const root = this.root(projectKey);
    if (!root) throw Error('BOT_PROJECT_DENIED');
    return { store: new BoardsStore({ homeDirectory: this.homeDirectory, projectKey }), root };
  }
  reserve(
    router: BotTriggerRouter,
    op: string,
    projectKey: string,
    cardId: string,
    updatedAt: number,
    botId: string,
  ) {
    const { store, root } = this.project(projectKey);
    const dispatchId = createHash('sha256')
      .update(JSON.stringify([op, projectKey, cardId, updatedAt, botId]))
      .digest('hex');
    const triggerId = this.bots.change(op, { kind: 'claim', dispatchId }, (tx) => {
      const p = loadBot(tx, botId);
      if (p.status !== 'active' || !p.allowedProjectKeys.includes(projectKey))
        throw Error('BOT_PROJECT_DENIED');
      return store.transaction(() => {
        const ledger = store.load();
        const c = ledger.cards.find((x) => x.id === cardId);
        const board = ledger.boards.find(
          (x) =>
            x.id === c?.boardId &&
            sameWorkspaceRoot(x.workspaceRoot, root) &&
            x.projectKey === projectKey,
        );
        if (
          !c ||
          !board ||
          c.freezeState?.freezing ||
          c.assignee?.kind !== 'bot' ||
          c.assignee.botId !== botId ||
          c.bindingState ||
          c.swarmRunId ||
          c.executionSpec?.kind === 'swarm' ||
          c.executionSpec?.agentId
        )
          throw Error('BOARD_BINDING_REQUIRED');
        const retry = c.dispatchId === dispatchId && c.column === 'doing';
        if (!retry) {
          if (c.updatedAt !== updatedAt || c.column !== 'todo' || c.dispatchId)
            throw Error('STALE_CARD');
          if (countActiveWip(ledger.cards, c.boardId) >= board.parallel)
            throw Error('BOARD_WIP_FULL');
          if (
            c.dependsOn.some(
              (id) =>
                !ledger.cards.some(
                  (x) =>
                    x.boardId === board.id &&
                    x.id === id &&
                    (x.column === 'review' || x.column === 'done'),
                ),
            )
          )
            throw Error('BOARD_DEPENDENCY');
          const reserved: BoardCard = {
            ...c,
            dispatchId,
            ownerPid: process.pid,
            column: 'doing',
            readiness: 'ready',
            runStatus: 'dispatched',
            updatedAt: Math.max(updatedAt + 1, Date.now()),
          };
          store.commit({ ...ledger, cards: ledger.cards.map((x) => (x === c ? reserved : x)) });
        }
        try {
          const receipt = router.admit(
            {
              botId,
              targetProjectKey: projectKey,
              prompt: prompt(c),
              source: {
                kind: 'board',
                boardId: board.id,
                cardId,
                initiator: 'owner',
                dispatchId,
                execution: { kind: 'single' },
              },
            },
            tx,
          );
          return receipt.triggerId;
        } catch (error) {
          if (!retry) store.commit(ledger);
          throw error;
        }
      });
    });
    const p = this.bots.transact((tx) => loadBot(tx, botId));
    if (p.status !== 'active' || !p.allowedProjectKeys.includes(projectKey))
      throw Error('BOT_PROJECT_DENIED');
    const ticket = router.list(botId).find((x) => x.triggerId === triggerId);
    if (!ticket) throw Error('BOT_TRIGGER_NOT_FOUND');
    return ticket;
  }
  /** 只信任项目账本持有的派发，不以请求里的身份为准。 */
  resolve(request: BotRequest) {
    const { targetProjectKey: key, source: s } = request;
    if (
      !key ||
      s.kind !== 'board' ||
      s.execution.kind !== 'single' ||
      s.execution.agentId ||
      !this.root(key)
    )
      return;
    const { store, root } = this.project(key);
    const ledger = store.load();
    const b = ledger.boards.find(
      (x) => x.id === s.boardId && x.projectKey === key && sameWorkspaceRoot(x.workspaceRoot, root),
    );
    const c = ledger.cards.find(
      (x) => x.id === s.cardId && x.boardId === s.boardId && x.dispatchId === s.dispatchId,
    );
    if (
      !b ||
      !c ||
      c.column !== 'doing' ||
      c.freezeState?.freezing ||
      c.assignee?.kind !== 'bot' ||
      c.assignee.botId !== request.botId ||
      c.bindingState ||
      c.swarmRunId ||
      c.executionSpec?.kind === 'swarm' ||
      c.executionSpec?.agentId ||
      prompt(c) !== request.prompt
    )
      return;
    return { useWorktree: c.useWorktree ?? b.defaultWorktree };
  }
  /** 同一派发仅允许一次终态投影，失败回到草稿等待用户重新确认。 */
  finish(request: Omit<BotRequest, 'prompt'>, success: boolean, sessionId?: string) {
    const { source: s, targetProjectKey: key } = request;
    if (!key || s.kind !== 'board' || !this.root(key)) return false;
    const { store } = this.project(key);
    store.transaction(() => {
      const ledger = store.load();
      const card = ledger.cards.find(
        (x) =>
          x.boardId === s.boardId &&
          x.id === s.cardId &&
          x.dispatchId === s.dispatchId &&
          x.column === 'doing',
      );
      if (
        !card ||
        card.freezeState?.freezing ||
        card.assignee?.kind !== 'bot' ||
        card.assignee.botId !== request.botId
      )
        return;
      const settled: BoardCard = {
        ...card,
        sessionId: success ? sessionId : undefined,
        ownerPid: undefined,
        dispatchId: undefined,
        column: success ? 'review' : 'todo',
        readiness: success ? 'ready' : 'draft',
        runStatus: success ? 'idle' : 'failed',
        needsYou: true,
        updatedAt: Math.max(card.updatedAt + 1, Date.now()),
      };
      store.commit({ ...ledger, cards: ledger.cards.map((c) => (c === card ? settled : c)) });
    });
    return true;
  }
}
