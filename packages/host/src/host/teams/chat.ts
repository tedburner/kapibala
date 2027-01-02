import { randomUUID } from 'node:crypto';
import { type TeamRuleMember, resolveExplicitMentions } from '@kiturone/kapibala';
import {
  commitCompletedTurn,
  loadThread,
  prepareHumanPost,
  readMessages,
  readTurns,
  threadMetaKey,
  threadsIndexKey,
  writeTurns,
} from './chat-helpers.js';
import { recoverExpiredLanes, recoverExpiredTriageRoutes, renewLaneLease } from './chat-lanes.js';
import {
  claimNextChatTurn,
  commitCreateSnapshot,
  commitFailTurn,
  commitRetryTurn,
  commitStopThread,
  commitSummaryDelivery,
  executeTriageOutsideLock,
} from './chat-ops.js';
import { loadTeam } from './profiles.js';
import type { TeamStore } from './store.js';
import type {
  TeamChangedEvent,
  TeamChatDispatchMode,
  TeamChatTurnRecord,
  TeamMemberRef,
  TeamMessage,
  TeamProfile,
  TeamThread,
  TeamThreadContextSnapshot,
} from './types.js';

/** 锁外 Triage 轻量路由回调契约（8s 超时由本服务兜底）。 */
export type TeamTriageRouter = (input: {
  readonly team: TeamProfile;
  readonly thread: TeamThread;
  readonly recentSummary: string;
  readonly userPrompt: string;
  readonly activeMembers: readonly TeamMemberRef[];
  readonly signal: AbortSignal;
}) => Promise<
  readonly { readonly memberKey: string; readonly reason?: string; readonly promptNote?: string }[]
>;

/** 锁外成员群聊发言执行器回调契约（运行于专用只读围栏与联合预算之下）。 */
export type TeamChatMemberExecutor = (input: {
  readonly team: TeamProfile;
  readonly thread: TeamThread;
  readonly member: TeamMemberRef;
  readonly turn: TeamChatTurnRecord;
  readonly contextMessages: readonly TeamMessage[];
  readonly signal: AbortSignal;
}) => Promise<{ readonly body: string }>;

/** 固定团队多 Bot 持久群聊引擎（A lead_only + B 锁外 8s Triage + 接力护栏 + Stop/Retry）。 */
export class TeamChatService {
  private readonly inflightControllers = new Map<
    string,
    { ctrl: AbortController; rootSequence: number; projectKey?: string }
  >();
  private readonly activeLanes = new Set<string>();
  private readonly listeners = new Set<(event: TeamChangedEvent) => void>();
  private readonly ownerHostId = `host_${randomUUID()}`;
  private eventSeq = 0;

  constructor(
    private readonly store: TeamStore,
    private readonly deps: {
      readonly isProjectTrusted: (projectKey: string) => boolean;
      readonly isBotActive: (botId: string) => boolean;
      readonly isBotAllowedInProject?: (botId: string, projectKey: string) => boolean;
      readonly routeTriage?: TeamTriageRouter;
      readonly executeMember?: TeamChatMemberExecutor;
      readonly now?: () => number;
    },
  ) {}

  subscribe(listener: (event: TeamChangedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emitThread(thread: TeamThread, kind: TeamChangedEvent['kind'], objectId?: string): void {
    this.emit(
      thread.teamId,
      kind,
      thread.stateRevision,
      thread.threadId,
      objectId,
      thread.projectKey,
    );
  }

  private emit(
    teamId: string,
    kind: TeamChangedEvent['kind'],
    stateRevision: number,
    threadId?: string,
    objectId?: string,
    projectKey?: string,
  ): void {
    const event: TeamChangedEvent = {
      teamId,
      ...(threadId ? { threadId } : {}),
      ...(projectKey ? { projectKey } : {}),
      stateRevision,
      eventSeq: ++this.eventSeq,
      kind,
      ...(objectId ? { objectId } : {}),
      at: this.deps.now?.() ?? Date.now(),
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* 单个订阅者异常不影响事件分发 */
      }
    }
  }

  /** 撤权广播加速取消本进程内所有受影响的在途群聊回合（含成员移除与项目撤权）。 */
  cancelByRevocation(
    teamId: string,
    removedMemberKeys?: readonly string[],
    removedProjectKeys?: readonly string[],
  ): void {
    const removedMembers =
      removedMemberKeys && removedMemberKeys.length > 0 ? new Set(removedMemberKeys) : null;
    const removedProjects =
      removedProjectKeys && removedProjectKeys.length > 0 ? new Set(removedProjectKeys) : null;
    for (const [key, entry] of this.inflightControllers) {
      const [tid, , memberKey] = key.split(':');
      if (tid !== teamId) continue;
      const memberHit = removedMembers && memberKey && removedMembers.has(memberKey);
      const projectHit =
        removedProjects && entry.projectKey && removedProjects.has(entry.projectKey);
      if ((!removedMembers && !removedProjects) || memberHit || projectHit) {
        entry.ctrl.abort(new Error('TEAM_MEMBER_REVOKED'));
      }
    }
  }

  listThreads(teamId: string): TeamThread[] {
    return this.store.transact((tx) => {
      const team = loadTeam(tx, teamId);
      const actualIds = tx.threadIdentities(teamId);
      let indexedIds: string[] = [];
      let indexBroken = false;
      try {
        const parsed = JSON.parse(tx.read(threadsIndexKey(teamId)) ?? 'null');
        if (Array.isArray(parsed)) indexedIds = parsed;
        else indexBroken = true;
      } catch {
        indexBroken = true;
      }
      const actualSet = new Set(actualIds);
      const merged = [
        ...indexedIds.filter((id) => actualSet.has(id)),
        ...actualIds.filter((id) => !indexedIds.includes(id)),
      ];
      if (indexBroken || merged.length !== indexedIds.length) {
        tx.write(threadsIndexKey(teamId), JSON.stringify(merged));
      }
      return merged
        .map((id) => {
          const raw = tx.read(threadMetaKey(teamId, id));
          return raw ? (JSON.parse(raw) as TeamThread) : undefined;
        })
        .filter(
          (item): item is TeamThread =>
            Boolean(item) &&
            (!item!.projectKey ||
              (team.allowedProjectKeys.includes(item!.projectKey) &&
                this.deps.isProjectTrusted(item!.projectKey))),
        );
    });
  }

  getThread(teamId: string, threadId: string): TeamThread {
    return this.store.transact((tx) => {
      const team = loadTeam(tx, teamId);
      const thread = loadThread(tx, teamId, threadId);
      if (
        thread.projectKey &&
        (!team.allowedProjectKeys.includes(thread.projectKey) ||
          !this.deps.isProjectTrusted(thread.projectKey))
      ) {
        throw Error('TEAM_PROJECT_DENIED');
      }
      return thread;
    });
  }

  listMessages(
    teamId: string,
    threadId: string,
    options: {
      readonly afterSeq?: number;
      readonly limit?: number;
      readonly latest?: boolean;
    } = {},
  ): {
    readonly thread: TeamThread;
    readonly messages: TeamMessage[];
    readonly turns: TeamChatTurnRecord[];
  } {
    return this.store.transact((tx) => {
      const team = loadTeam(tx, teamId);
      const thread = loadThread(tx, teamId, threadId);
      if (
        thread.projectKey &&
        (!team.allowedProjectKeys.includes(thread.projectKey) ||
          !this.deps.isProjectTrusted(thread.projectKey))
      ) {
        throw Error('TEAM_PROJECT_DENIED');
      }
      const now = this.deps.now?.() ?? Date.now();
      const turns = readTurns(tx, teamId, threadId);
      if (recoverExpiredLanes({ tx, teamId, threadId, turns, now })) {
        writeTurns(tx, teamId, threadId, turns);
      }
      recoverExpiredTriageRoutes(tx, teamId, threadId, now);
      const afterSeq = options.afterSeq ?? 0;
      const limit = Math.min(200, Math.max(1, options.limit ?? 50));
      const filtered = readMessages(tx, teamId, threadId).filter((m) => m.seq > afterSeq);
      const messages = options.latest ? filtered.slice(-limit) : filtered.slice(0, limit);
      return { thread, messages, turns };
    });
  }

  createThread(
    operationId: string,
    input: {
      readonly teamId: string;
      readonly title: string;
      readonly projectKey?: string;
      readonly dispatchMode?: TeamChatDispatchMode;
    },
  ): TeamThread {
    const now = this.deps.now?.() ?? Date.now();
    const thread = this.store.change(operationId, { op: 'createThread', ...input }, (tx) => {
      const team = loadTeam(tx, input.teamId);
      if (team.status !== 'active') throw Error('TEAM_INACTIVE');
      if (
        input.projectKey !== undefined &&
        (!team.allowedProjectKeys.includes(input.projectKey) ||
          !this.deps.isProjectTrusted(input.projectKey))
      ) {
        throw Error('TEAM_PROJECT_DENIED');
      }
      const threadId = `tth_${randomUUID()}`;
      const meta: TeamThread = {
        schemaVersion: 1,
        threadId,
        teamId: input.teamId,
        title: input.title.trim().slice(0, 120) || `${team.name} 群聊`,
        ...(input.projectKey ? { projectKey: input.projectKey } : {}),
        ...(input.dispatchMode ? { dispatchMode: input.dispatchMode } : {}),
        stateRevision: 1,
        stoppedThroughSequence: 0,
        memberContiguousSeenSeq: {},
        lastSeq: 0,
        archived: false,
        createdAt: now,
        updatedAt: now,
      };
      tx.write(threadMetaKey(input.teamId, threadId), JSON.stringify(meta));
      const ids: string[] = JSON.parse(tx.read(threadsIndexKey(input.teamId)) ?? '[]');
      ids.unshift(threadId);
      tx.write(threadsIndexKey(input.teamId), JSON.stringify(ids));
      return meta;
    });
    this.emitThread(thread, 'thread_updated');
    return thread;
  }

  updateThread(
    operationId: string,
    teamId: string,
    threadId: string,
    patch: {
      readonly title?: string;
      readonly dispatchMode?: TeamChatDispatchMode | null;
      readonly archived?: boolean;
    },
  ): TeamThread {
    const now = this.deps.now?.() ?? Date.now();
    const updated = this.store.change(
      operationId,
      { op: 'updateThread', teamId, threadId, ...patch },
      (tx) => {
        loadTeam(tx, teamId);
        const prev = loadThread(tx, teamId, threadId);
        const next: TeamThread = {
          ...prev,
          title:
            patch.title !== undefined ? patch.title.trim().slice(0, 120) || prev.title : prev.title,
          ...(patch.dispatchMode === null
            ? { dispatchMode: undefined }
            : patch.dispatchMode !== undefined
              ? { dispatchMode: patch.dispatchMode }
              : prev.dispatchMode
                ? { dispatchMode: prev.dispatchMode }
                : {}),
          archived: patch.archived ?? prev.archived,
          stateRevision: prev.stateRevision + 1,
          updatedAt: now,
        };
        tx.write(threadMetaKey(teamId, threadId), JSON.stringify(next));
        return next;
      },
    );
    this.emitThread(updated, 'thread_updated');
    return updated;
  }

  async postHumanMessage(
    operationId: string,
    input: {
      readonly teamId: string;
      readonly threadId: string;
      readonly body: string;
      readonly mentionMemberKeys?: readonly string[];
      readonly quoteMessageIds?: readonly string[];
    },
  ): Promise<{
    readonly thread: TeamThread;
    readonly message: TeamMessage;
    readonly turns: TeamChatTurnRecord[];
  }> {
    if (!this.deps.executeMember) throw Error('TEAM_EXECUTOR_UNAVAILABLE');
    const body = input.body.trim();
    if (!body || Buffer.byteLength(body, 'utf8') > 32 * 1024) throw Error('TEAM_MESSAGE_INVALID');
    const now = this.deps.now?.() ?? Date.now();

    const prepared = prepareHumanPost({
      store: this.store,
      operationId,
      ownerHostId: this.ownerHostId,
      input,
      now,
      isProjectTrusted: this.deps.isProjectTrusted,
      toRuleMembers: (members, pk) => this.toRuleMembers(members, pk),
      resolveExplicitMentions,
    });

    if (!prepared.replayed) {
      this.emitThread(prepared.thread, 'message_appended', prepared.message.messageId);
    }
    if (!prepared.replayed && prepared.needsTriage && prepared.routeGeneration !== undefined) {
      const routedTurns = await this.runTriageOutsideLock(
        prepared.team,
        prepared.thread,
        prepared.message,
        prepared.routeGeneration,
      );
      void this.drainTurns(input.teamId, input.threadId);
      return {
        thread: this.getThread(input.teamId, input.threadId),
        message: prepared.message,
        turns: routedTurns,
      };
    }
    if (prepared.createdTurns.length > 0) void this.drainTurns(input.teamId, input.threadId);
    return { thread: prepared.thread, message: prepared.message, turns: prepared.createdTurns };
  }

  stopThread(
    operationId: string,
    teamId: string,
    threadId: string,
    targetRootSequence?: number,
  ): TeamThread {
    const updated = commitStopThread({
      store: this.store,
      operationId,
      teamId,
      threadId,
      targetRootSequence,
      now: this.deps.now?.() ?? Date.now(),
    });
    for (const [key, entry] of this.inflightControllers) {
      if (
        key.startsWith(`${teamId}:${threadId}:`) &&
        entry.rootSequence <= updated.stoppedThroughSequence
      ) {
        entry.ctrl.abort(new Error('STOPPED_BY_USER'));
      }
    }
    this.emitThread(updated, 'thread_updated');
    return updated;
  }

  retryTurn(
    operationId: string,
    teamId: string,
    threadId: string,
    turnId: string,
  ): TeamChatTurnRecord {
    const retried = commitRetryTurn({
      store: this.store,
      operationId,
      teamId,
      threadId,
      turnId,
      now: this.deps.now?.() ?? Date.now(),
      isBotActive: this.deps.isBotActive,
    });
    void this.drainTurns(teamId, threadId);
    return retried;
  }

  createContextSnapshot(
    operationId: string,
    input: {
      readonly teamId: string;
      readonly threadId: string;
      readonly messageIds: readonly string[];
      readonly projectKey?: string;
    },
  ): TeamThreadContextSnapshot {
    return commitCreateSnapshot({
      store: this.store,
      operationId,
      input,
      now: this.deps.now?.() ?? Date.now(),
      isProjectTrusted: this.deps.isProjectTrusted,
    });
  }

  appendSummaryDelivery(input: {
    readonly teamId: string;
    readonly threadId: string;
    readonly deliveryKey: string;
    readonly kind: 'swarm_summary' | 'board_link';
    readonly body: string;
    readonly linkedRunId?: string;
    readonly linkedCardId?: string;
  }): TeamMessage | undefined {
    const res = commitSummaryDelivery({
      store: this.store,
      ...input,
      now: this.deps.now?.() ?? Date.now(),
    });
    if (res) this.emitThread(res.thread, 'message_appended', res.message.messageId);
    return res?.message;
  }

  private runTriageOutsideLock(
    team: TeamProfile,
    thread: TeamThread,
    message: TeamMessage,
    routeGeneration: number,
  ): Promise<TeamChatTurnRecord[]> {
    return executeTriageOutsideLock({
      store: this.store,
      team,
      thread,
      message,
      routeGeneration,
      inflightControllers: this.inflightControllers,
      isBotActive: this.deps.isBotActive,
      isBotAllowedInProject: this.deps.isBotAllowedInProject,
      routeTriage: this.deps.routeTriage,
      now: () => this.deps.now?.() ?? Date.now(),
    });
  }

  async drainTurns(teamId: string, threadId: string): Promise<void> {
    if (!this.deps.executeMember) return;
    while (true) {
      const claimed = this.claimNextTurn(teamId, threadId);
      if (!claimed) break;
      const { team, thread, member, turn, fencingToken, contextMessages } = claimed;
      const laneKey = `${teamId}:${threadId}:${member.memberKey}`;
      const ctrlKey = `${laneKey}:${turn.turnId}`;
      const ctrl = new AbortController();
      this.activeLanes.add(laneKey);
      this.inflightControllers.set(ctrlKey, {
        ctrl,
        rootSequence: turn.rootSequence,
        projectKey: thread.projectKey,
      });
      const heartbeat = setInterval(() => {
        try {
          const ok = this.store.transact((tx) =>
            renewLaneLease({
              tx,
              teamId,
              threadId,
              memberKey: member.memberKey,
              turnId: turn.turnId,
              ownerHostId: this.ownerHostId,
              fencingToken,
              now: this.deps.now?.() ?? Date.now(),
            }),
          );
          if (!ok) ctrl.abort(new Error('LEASE_LOST'));
        } catch {
          ctrl.abort(new Error('LEASE_LOST'));
        }
      }, 10_000);
      try {
        const output = await this.deps.executeMember({
          team,
          thread,
          member,
          turn,
          contextMessages,
          signal: ctrl.signal,
        });
        this.completeTurn(teamId, threadId, turn.turnId, fencingToken, output.body);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        commitFailTurn({
          store: this.store,
          teamId,
          threadId,
          turnId: turn.turnId,
          fencingToken,
          status: ctrl.signal.aborted && reason === 'STOPPED_BY_USER' ? 'cancelled' : 'failed',
          reasonCode: reason,
          now: this.deps.now?.() ?? Date.now(),
        });
      } finally {
        clearInterval(heartbeat);
        this.inflightControllers.delete(ctrlKey);
        this.activeLanes.delete(laneKey);
      }
    }
  }

  private claimNextTurn(teamId: string, threadId: string) {
    return claimNextChatTurn({
      store: this.store,
      teamId,
      threadId,
      ownerHostId: this.ownerHostId,
      now: this.deps.now?.() ?? Date.now(),
      activeLanes: this.activeLanes,
      isProjectTrusted: this.deps.isProjectTrusted,
      isBotActive: this.deps.isBotActive,
      isBotAllowedInProject: this.deps.isBotAllowedInProject,
    });
  }

  private completeTurn(
    teamId: string,
    threadId: string,
    turnId: string,
    fencingToken: number,
    body: string,
  ): void {
    const res = commitCompletedTurn({
      store: this.store,
      teamId,
      threadId,
      turnId,
      fencingToken,
      body,
      now: this.deps.now?.() ?? Date.now(),
      isProjectTrusted: this.deps.isProjectTrusted,
      isBotActive: this.deps.isBotActive,
      isBotAllowedInProject: this.deps.isBotAllowedInProject,
      toRuleMembers: (members, pk) => this.toRuleMembers(members, pk),
    });
    if (res) this.emitThread(res.thread, 'message_appended', res.message.messageId);
  }

  private toRuleMembers(members: readonly TeamMemberRef[], projectKey?: string): TeamRuleMember[] {
    return members.map((m) => ({
      memberKey: m.memberKey,
      handle: m.handle,
      kind: m.kind,
      active:
        m.kind === 'bot'
          ? this.deps.isBotActive(m.botId) &&
            (!projectKey ||
              !this.deps.isBotAllowedInProject ||
              this.deps.isBotAllowedInProject(m.botId, projectKey))
          : true,
    }));
  }
}
