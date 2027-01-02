import type { BoardsStore } from '../boards/store.js';
import type { BoardCard } from '../boards/types.js';
import type { AssigneeRef } from '../bots/types.js';
import type { TeamProfileService } from './profiles.js';
import type { TeamProfile } from './types.js';

/** 校验卡片是否可由指定 Team 派发（阻断暂停/归档、未绑定、冻结态或无项目授权）。 */
export function authorizeTeamBoardDispatch(options: {
  readonly card: BoardCard;
  readonly projectKey: string;
  readonly team: TeamProfile;
  readonly isProjectTrusted: (projectKey: string) => boolean;
  readonly isBotActive: (botId: string) => boolean;
}): void {
  const { card, projectKey, team, isProjectTrusted, isBotActive } = options;
  if (card.freezeState?.freezing) throw Error('BOARD_CARD_FREEZING');
  if (card.bindingState === 'unbound_team' || card.bindingState === 'unbound_bot') {
    throw Error('BOARD_BINDING_REQUIRED');
  }
  if (card.assignee?.kind !== 'team' || card.assignee.teamId !== team.teamId) {
    throw Error('BOARD_TEAM_MISMATCH');
  }
  if (team.status !== 'active') throw Error('TEAM_INACTIVE');
  if (!team.allowedProjectKeys.includes(projectKey) || !isProjectTrusted(projectKey)) {
    throw Error('TEAM_PROJECT_DENIED');
  }
  const lead = team.members.find((m) => m.memberKey === team.leadMemberKey);
  if (!lead || lead.kind !== 'bot' || !isBotActive(lead.botId)) {
    throw Error('TEAM_LEAD_INACTIVE');
  }
}

/** 校验迟到回调的代次与冻结态，阻断改派后旧派发越代写回。 */
export function assertCardAssignmentCurrent(
  card: BoardCard,
  expectedAssignmentRevision?: number,
): void {
  if (card.freezeState?.freezing) throw Error('BOARD_CARD_FREEZING');
  if (
    expectedAssignmentRevision !== undefined &&
    (card.assignmentRevision ?? 0) !== expectedAssignmentRevision
  ) {
    throw Error('BOARD_ASSIGNMENT_STALE');
  }
}

/**
 * 看板 Team 指派、专用重绑与两阶段安全改派服务：
 * - 阶段 1（项目锁内）：写入 `freezeState.freezing = true`，立即阻断新派发与旧回调；
 * - 阶段 2（锁外）：由调用方异步取消在途 Bot/Swarm 运行并确认副作用停稳；
 * - 阶段 3（重新入锁）：核对 `freezeGeneration` 后清除冻结、递增 `assignmentRevision` 并落盘新负责人。
 */
export class TeamBoardService {
  constructor(
    private readonly teams: TeamProfileService,
    private readonly deps: {
      readonly isProjectTrusted: (projectKey: string) => boolean;
      readonly isBotActive: (botId: string) => boolean;
      readonly now?: () => number;
    },
  ) {}

  /** 阶段 1：锁内冻结卡片，记录 freezeGeneration 与待取消旧派发凭据。 */
  beginReassignmentFreeze(
    boards: BoardsStore,
    cardId: string,
    targetAssignee: AssigneeRef,
  ): {
    readonly card: BoardCard;
    readonly freezeGeneration: number;
    readonly previousDispatchId?: string;
    readonly previousSwarmRunId?: string;
  } {
    const now = this.deps.now?.() ?? Date.now();
    return boards.transaction(() => {
      const ledger = boards.load();
      const idx = ledger.cards.findIndex((c) => c.id === cardId);
      if (idx < 0) throw Error('BOARD_CARD_NOT_FOUND');
      const card = ledger.cards[idx]!;
      if (card.freezeState?.freezing) throw Error('BOARD_CARD_ALREADY_FREEZING');
      const freezeGeneration =
        Math.max(card.freezeState?.freezeGeneration ?? 0, card.assignmentRevision ?? 0) + 1;
      const next: BoardCard = {
        ...card,
        freezeState: {
          freezing: true,
          freezeGeneration,
          ...(card.dispatchId ? { previousDispatchId: card.dispatchId } : {}),
          targetAssignee,
        },
        updatedAt: now,
      };
      const cards = ledger.cards.map((c, i) => (i === idx ? next : c));
      boards.commit({ ...ledger, cards });
      return {
        card: next,
        freezeGeneration,
        previousDispatchId: card.dispatchId,
        previousSwarmRunId: card.swarmRunId,
      };
    });
  }

  /** 阶段 3：锁外确认旧派发已停稳后，重新入锁核对 freezeGeneration 并提交新负责人。 */
  commitReassignment(
    boards: BoardsStore,
    input: {
      readonly cardId: string;
      readonly projectKey: string;
      readonly freezeGeneration: number;
      readonly targetAssignee: AssigneeRef;
      readonly assigneeLabel?: string;
      /** 当原卡片存在在途派发或 Swarm 运行时，必须显式确认外部副作用已停稳才可提交改派。 */
      readonly previousExecutionSettled?: boolean;
    },
  ): BoardCard {
    const now = this.deps.now?.() ?? Date.now();
    if (input.targetAssignee.kind === 'team') {
      const team = this.teams.get(input.targetAssignee.teamId);
      if (team.status !== 'active') throw Error('TEAM_INACTIVE');
      if (
        !team.allowedProjectKeys.includes(input.projectKey) ||
        !this.deps.isProjectTrusted(input.projectKey)
      ) {
        throw Error('TEAM_PROJECT_DENIED');
      }
    }
    return boards.transaction(() => {
      const ledger = boards.load();
      const idx = ledger.cards.findIndex((c) => c.id === input.cardId);
      if (idx < 0) throw Error('BOARD_CARD_NOT_FOUND');
      const card = ledger.cards[idx]!;
      const board = ledger.boards.find((b) => b.id === card.boardId);
      if (!board || board.projectKey !== input.projectKey) throw Error('BOARD_PROJECT_MISMATCH');
      if (
        !card.freezeState?.freezing ||
        card.freezeState.freezeGeneration !== input.freezeGeneration ||
        JSON.stringify(card.freezeState.targetAssignee) !== JSON.stringify(input.targetAssignee)
      ) {
        throw Error('BOARD_FREEZE_MISMATCH');
      }
      if (
        (card.freezeState.previousDispatchId || card.swarmRunId) &&
        input.previousExecutionSettled !== true
      ) {
        throw Error('BOARD_PREVIOUS_EXECUTION_ACTIVE');
      }
      const nextRev = Math.max(card.assignmentRevision ?? 0, input.freezeGeneration);
      const history = [
        ...card.history,
        {
          at: now,
          event: 'reassigned' as const,
          note: `assignmentRevision=${nextRev}${card.sessionId ? `,prevSession=${card.sessionId}` : ''}`,
        },
      ].slice(-40);
      const next: BoardCard = {
        ...card,
        assignee: input.targetAssignee,
        bindingState: undefined,
        ...(input.assigneeLabel ? { assigneeLabel: input.assigneeLabel } : {}),
        assignmentRevision: nextRev,
        freezeState: undefined,
        column: card.column === 'doing' ? 'todo' : card.column,
        readiness: card.column === 'doing' ? 'ready' : card.readiness,
        dispatchId: undefined,
        sessionId: undefined,
        swarmRunId: undefined,
        ownerPid: undefined,
        runStatus: 'idle',
        needsYou: false,
        history,
        updatedAt: now,
      };
      const cards = ledger.cards.map((c, i) => (i === idx ? next : c));
      boards.commit({ ...ledger, cards });
      return next;
    });
  }

  /** 专用 `unbound_team` 重绑流程：核对本机 Team 活跃与项目授权，禁止普通 Bot 重绑绕过。 */
  rebindTeamCard(
    boards: BoardsStore,
    cardId: string,
    projectKey: string,
    teamId: string,
  ): BoardCard {
    const team = this.teams.get(teamId);
    if (team.status !== 'active') throw Error('TEAM_INACTIVE');
    if (!team.allowedProjectKeys.includes(projectKey) || !this.deps.isProjectTrusted(projectKey)) {
      throw Error('TEAM_PROJECT_DENIED');
    }
    const now = this.deps.now?.() ?? Date.now();
    return boards.transaction(() => {
      const ledger = boards.load();
      const idx = ledger.cards.findIndex((c) => c.id === cardId);
      if (idx < 0) throw Error('BOARD_CARD_NOT_FOUND');
      const card = ledger.cards[idx]!;
      const board = ledger.boards.find((b) => b.id === card.boardId);
      if (!board || board.projectKey !== projectKey) throw Error('BOARD_PROJECT_MISMATCH');
      if (card.freezeState?.freezing) throw Error('BOARD_CARD_FREEZING');
      if (card.bindingState !== 'unbound_team') throw Error('BOARD_NOT_UNBOUND_TEAM');
      const nextRev = (card.assignmentRevision ?? 0) + 1;
      const next: BoardCard = {
        ...card,
        assignee: { kind: 'team', teamId },
        bindingState: undefined,
        assigneeLabel: team.name,
        assignmentRevision: nextRev,
        updatedAt: now,
      };
      const cards = ledger.cards.map((c, i) => (i === idx ? next : c));
      boards.commit({ ...ledger, cards });
      return next;
    });
  }
}
