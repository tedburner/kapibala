import { createHash, randomUUID } from 'node:crypto';
import type { EventLogger } from '@kiturone/kapibala';
import { BoardsStore } from '../boards/store.js';
import { type BoardCard, MAX_CARDS_PER_BOARD } from '../boards/types.js';
import { TeamBoardService } from './boards.js';
import { type TeamChatMemberExecutor, TeamChatService, type TeamTriageRouter } from './chat.js';
import { createDefaultTeamRuntimeExecutors } from './default-executor.js';
import { type TeamFormationPlanResult, buildTeamFormationPlan } from './formations.js';
import { JointBudgetCoordinator } from './joint-budget.js';
import { TeamMemoryService } from './memory.js';
import { TeamProfileService } from './profiles.js';
import { TeamStore, assertTeamId, teamSegment } from './store.js';
import type {
  TeamChangedEvent,
  TeamFormationStrategy,
  TeamThreadContextSnapshot,
} from './types.js';

export interface TeamRuntimeOptions {
  readonly homeDirectory: string;
  readonly isProjectTrusted: (projectKey: string) => boolean;
  readonly isBotActive: (botId: string) => boolean;
  readonly isBotAllowedInProject?: (botId: string, projectKey: string) => boolean;
  readonly getBotRevision?: (botId: string) => number | undefined;
  readonly routeTriage?: TeamTriageRouter;
  readonly executeMember?: TeamChatMemberExecutor;
  /** 生产入口启用默认模型执行器与 Triage 路由器（经 JointBudgetCoordinator 计费；无可用模型时仍抛 TEAM_EXECUTOR_UNAVAILABLE）。 */
  readonly useDefaultExecutors?: boolean;
  readonly logger?: EventLogger;
  readonly now?: () => number;
}

/** 固定团队运行时总门面：统一装配存储、身份撤权、持久群聊、共享知识、联合预算与看板/蜂群承接。 */
export class TeamRuntime {
  readonly store: TeamStore;
  readonly profiles: TeamProfileService;
  readonly chat: TeamChatService;
  readonly memory: TeamMemoryService;
  readonly budget: JointBudgetCoordinator;
  readonly boards: TeamBoardService;
  private readonly homeDirectory: string;
  private readonly isProjectTrusted: (projectKey: string) => boolean;
  private readonly isBotActive: (botId: string) => boolean;
  private readonly isBotAllowedInProject?: (botId: string, projectKey: string) => boolean;
  private readonly getBotRevision?: (botId: string) => number | undefined;
  private readonly now: () => number;

  constructor(options: TeamRuntimeOptions) {
    this.homeDirectory = options.homeDirectory;
    this.isProjectTrusted = options.isProjectTrusted;
    this.isBotActive = options.isBotActive;
    this.isBotAllowedInProject = options.isBotAllowedInProject;
    this.getBotRevision = options.getBotRevision;
    this.now = options.now ?? (() => Date.now());
    this.store = new TeamStore(options.homeDirectory, { logger: options.logger });
    this.profiles = new TeamProfileService(this.store, {
      isProjectTrusted: options.isProjectTrusted,
      isBotActive: options.isBotActive,
      now: options.now,
    });
    const defaultExec = options.useDefaultExecutors
      ? createDefaultTeamRuntimeExecutors({
          homeDirectory: options.homeDirectory,
          getBudget: () => this.budget,
        })
      : undefined;
    this.chat = new TeamChatService(this.store, {
      isProjectTrusted: options.isProjectTrusted,
      isBotActive: options.isBotActive,
      isBotAllowedInProject: options.isBotAllowedInProject,
      routeTriage: options.routeTriage ?? defaultExec?.routeTriage,
      executeMember: options.executeMember ?? defaultExec?.executeMember,
      now: options.now,
    });
    this.memory = new TeamMemoryService(
      this.store,
      options.isProjectTrusted,
      options.now,
      options.isBotActive,
    );
    this.budget = new JointBudgetCoordinator(
      this.store,
      options.now ? () => new Date(options.now!()) : undefined,
    );
    this.boards = new TeamBoardService(this.profiles, {
      isProjectTrusted: options.isProjectTrusted,
      isBotActive: options.isBotActive,
      now: options.now,
    });

    // 撤权事件自动联动取消本进程在途群聊回合（含成员移除与项目撤权）
    this.profiles.onRevocation((notice) => {
      this.chat.cancelByRevocation(
        notice.teamId,
        notice.removedMemberKeys,
        notice.removedProjectKeys,
      );
    });
  }

  /** 读取已冻结的群聊上下文快照（复核项目授权与内容完整性）。 */
  getSnapshot(teamId: string, snapshotId: string): TeamThreadContextSnapshot {
    const id = assertTeamId(teamId);
    const sid = teamSegment(snapshotId);
    const team = this.profiles.get(id);
    const snap = this.store.transact((tx) => {
      const raw = tx.read(`${id}/snapshots/${sid}.json`);
      if (!raw) throw Error('TEAM_SNAPSHOT_NOT_FOUND');
      return JSON.parse(raw) as TeamThreadContextSnapshot;
    });
    if (
      snap.teamId !== id ||
      !team.allowedProjectKeys.includes(snap.projectKey) ||
      !this.isProjectTrusted(snap.projectKey)
    ) {
      throw Error('TEAM_PROJECT_DENIED');
    }
    const digest = createHash('sha256').update(snap.excerpt).digest('hex');
    if (digest !== snap.contentDigest) throw Error('TEAM_SNAPSHOT_CORRUPT');
    return snap;
  }

  /** 从群聊冻结快照一键生成 Legion 阵型 Swarm 计划与 v2 teamOrigin 元数据。 */
  buildSwarmPlanFromSnapshot(input: {
    readonly teamId: string;
    readonly threadId: string;
    readonly snapshotId: string;
    readonly goal: string;
    readonly formation?: TeamFormationStrategy;
    readonly botRevisions?: Readonly<Record<string, number>>;
    readonly verifierMemberKey?: string;
  }): {
    readonly formation: TeamFormationPlanResult;
    readonly teamOrigin: {
      readonly teamId: string;
      readonly threadId: string;
      readonly teamRevision: number;
    };
    readonly snapshot: TeamThreadContextSnapshot;
  } {
    const team = this.profiles.get(input.teamId);
    if (team.status !== 'active') throw Error('TEAM_INACTIVE');
    const snapshot = this.getSnapshot(input.teamId, input.snapshotId);
    if (snapshot.threadId !== input.threadId) throw Error('TEAM_SNAPSHOT_THREAD_MISMATCH');
    if (snapshot.teamRevision !== team.revision) throw Error('TEAM_SNAPSHOT_STALE');
    const botRevisions: Record<string, number> = { ...(input.botRevisions ?? {}) };
    for (const m of team.members) {
      if (m.kind === 'bot') {
        if (!this.isBotActive(m.botId)) throw Error('TEAM_MEMBER_REVOKED');
        if (
          this.isBotAllowedInProject &&
          !this.isBotAllowedInProject(m.botId, snapshot.projectKey)
        ) {
          throw Error('TEAM_PROJECT_DENIED');
        }
        if (this.getBotRevision) {
          const rev = this.getBotRevision(m.botId);
          if (rev !== undefined) botRevisions[m.botId] = rev;
        }
      }
    }
    const formation = buildTeamFormationPlan({
      team,
      goal: `${input.goal.trim()}\n\n[群聊冻结上下文 ${snapshot.snapshotId}]\n${snapshot.excerpt}`,
      strategy: input.formation,
      botRevisions,
      verifierMemberKey: input.verifierMemberKey,
    });
    return {
      formation,
      teamOrigin: { teamId: team.teamId, threadId: input.threadId, teamRevision: team.revision },
      snapshot,
    };
  }

  /**
   * 从群聊冻结快照创建指派给本 Team 的看板卡片，并幂等向群聊回写 board_link 摘要。
   * 安全边界：私有群聊正文严禁拼入可导出 `body`，仅通过 `originSnapshotId` 在本机受管目录引用。
   */
  createBoardCardFromSnapshot(
    boardsStore: BoardsStore,
    input: {
      readonly teamId: string;
      readonly threadId: string;
      readonly snapshotId: string;
      readonly boardId: string;
      readonly title: string;
      readonly summary?: string;
      readonly operationId?: string;
    },
  ): BoardCard {
    const team = this.profiles.get(input.teamId);
    if (team.status !== 'active') throw Error('TEAM_INACTIVE');
    const snapshot = this.getSnapshot(input.teamId, input.snapshotId);
    if (snapshot.threadId !== input.threadId) throw Error('TEAM_SNAPSHOT_THREAD_MISMATCH');
    if (snapshot.teamRevision !== team.revision) throw Error('TEAM_SNAPSHOT_STALE');
    const now = this.now();
    const sourceKey = input.operationId
      ? `team_snapshot:${team.teamId}:${input.operationId}`
      : undefined;
    const card = boardsStore.transaction(() => {
      const ledger = boardsStore.load();
      const board = ledger.boards.find((b) => b.id === input.boardId);
      if (!board) throw Error('BOARD_NOT_FOUND');
      if (board.projectKey !== snapshot.projectKey) throw Error('BOARD_PROJECT_MISMATCH');
      if (sourceKey) {
        const existing = ledger.cards.find(
          (c) => c.boardId === board.id && c.sourceKey === sourceKey,
        );
        if (existing) {
          if (
            existing.originSnapshotId !== snapshot.snapshotId ||
            existing.assignee?.kind !== 'team' ||
            existing.assignee.teamId !== team.teamId
          ) {
            throw Error('OPERATION_CONFLICT');
          }
          return existing;
        }
      }
      if (ledger.cards.filter((c) => c.boardId === board.id).length >= MAX_CARDS_PER_BOARD) {
        throw Error('BOARD_CARD_LIMIT_EXCEEDED');
      }
      const created: BoardCard = {
        id: `card_${randomUUID()}`,
        boardId: board.id,
        title: input.title.trim().slice(0, 160) || `${team.name} 任务`,
        body: input.summary?.trim() || '',
        column: 'todo',
        order: ledger.cards.filter((c) => c.boardId === board.id && c.column === 'todo').length,
        assignee: { kind: 'team', teamId: team.teamId },
        assigneeLabel: team.name,
        assignmentRevision: 1,
        originSnapshotId: snapshot.snapshotId,
        ...(sourceKey ? { sourceKey } : {}),
        readiness: 'ready',
        priority: 'medium',
        tags: [],
        dependsOn: [],
        runStatus: 'idle',
        needsYou: false,
        history: [{ at: now, event: 'created', note: 'from_team_snapshot' }],
        createdAt: now,
        updatedAt: now,
      };
      boardsStore.commit({ ...ledger, cards: [...ledger.cards, created] });
      return created;
    });
    this.chat.appendSummaryDelivery({
      teamId: team.teamId,
      threadId: input.threadId,
      deliveryKey: `board_card:${card.id}`,
      kind: 'board_link',
      body: `已从群聊快照创建看板卡片「${card.title}」（${card.id}），负责人：${team.name}。`,
      linkedCardId: card.id,
    });
    return card;
  }

  /** 为指定项目打开受管 BoardsStore（便于 CLI/Desktop 无额外内部导入直接承接看板操作）。 */
  openBoardsStore(projectKey: string): BoardsStore {
    return new BoardsStore({ homeDirectory: this.homeDirectory, projectKey });
  }

  /** 订阅团队群聊与档案变更事件（供桌面与远程摘要推送）。 */
  onChanged(listener: (event: TeamChangedEvent) => void): () => void {
    const offChat = this.chat.subscribe(listener);
    const offProfile = this.profiles.onChange((teamId, revision) => {
      listener({
        teamId,
        kind: 'team_updated',
        stateRevision: revision,
        eventSeq: revision,
        at: this.now(),
      });
    });
    return () => {
      offChat();
      offProfile();
    };
  }
}
