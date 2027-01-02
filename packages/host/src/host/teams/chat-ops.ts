import { randomUUID } from 'node:crypto';
import {
  TEAM_CHAT_LIMITS,
  computeContiguousSeenSeq,
  countReservedLoopSlots,
} from '@kiturone/kapibala';
import { redactCommonSecrets } from '../redaction.js';
import {
  appendThreadMessage,
  buildContextSnapshot,
  clipMessagesByBytes,
  commitTriageResult,
  loadThread,
  readMessages,
  readTurns,
  threadDeliveriesKey,
  threadMetaKey,
  writeTurns,
} from './chat-helpers.js';
import {
  acquireLaneLease,
  isTriageRoutePending,
  recoverExpiredLanes,
  releaseLaneLease,
  releaseLaneLeaseByTurn,
} from './chat-lanes.js';
import type { TeamTriageRouter } from './chat.js';
import { loadTeam } from './profiles.js';
import { type TeamStore, parseJsonlWithTailRepair } from './store.js';
import type { TeamChatTurnRecord, TeamMessage, TeamProfile, TeamThread } from './types.js';

/** 锁内执行一键 Stop：推进 stoppedThroughSequence 并取消水位内未终结回合。 */
export function commitStopThread(options: {
  readonly store: TeamStore;
  readonly operationId: string;
  readonly teamId: string;
  readonly threadId: string;
  readonly targetRootSequence?: number;
  readonly now: number;
}): TeamThread {
  const { store, operationId, teamId, threadId, targetRootSequence, now } = options;
  return store.change(
    operationId,
    { op: 'stopThread', teamId, threadId, targetRootSequence },
    (tx) => {
      loadTeam(tx, teamId);
      const prev = loadThread(tx, teamId, threadId);
      const target = targetRootSequence ?? prev.lastSeq;
      if (!Number.isSafeInteger(target) || target < 0 || target > prev.lastSeq) {
        throw Error('TEAM_INVALID_SEQUENCE');
      }
      const nextStopped = Math.max(prev.stoppedThroughSequence, target);
      const turns = readTurns(tx, teamId, threadId);
      let changed = false;
      const nextTurns = turns.map((t) => {
        if (t.rootSequence <= nextStopped && (t.status === 'queued' || t.status === 'running')) {
          changed = true;
          if (t.status === 'running') {
            releaseLaneLeaseByTurn({
              tx,
              teamId,
              threadId,
              memberKey: t.memberKey,
              turnId: t.turnId,
            });
          }
          return {
            ...t,
            status: 'cancelled' as const,
            reasonCode: 'STOPPED_BY_USER',
            updatedAt: now,
          };
        }
        return t;
      });
      if (changed) writeTurns(tx, teamId, threadId, nextTurns);
      // 按成员去重单次计算水位，避免重复全量排序
      const memberKeys = new Set(nextTurns.map((t) => t.memberKey));
      const nextSeen: Record<string, number> = { ...prev.memberContiguousSeenSeq };
      for (const mk of memberKeys) {
        nextSeen[mk] = computeContiguousSeenSeq(nextTurns, mk, nextSeen[mk] ?? 0);
      }
      const next: TeamThread = {
        ...prev,
        stoppedThroughSequence: nextStopped,
        memberContiguousSeenSeq: nextSeen,
        stateRevision: prev.stateRevision + 1,
        updatedAt: now,
      };
      tx.write(threadMetaKey(teamId, threadId), JSON.stringify(next));
      tx.audit('host.teams.chat', 'team.chat_stopped', {
        teamId,
        threadId,
        seq: nextStopped,
        decision: 'stopped',
      });
      return next;
    },
  );
}

/** 锁内执行中断/失败回合手动重试（崩溃恢复绝不自动重放）。 */
export function commitRetryTurn(options: {
  readonly store: TeamStore;
  readonly operationId: string;
  readonly teamId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly now: number;
  readonly isBotActive: (botId: string) => boolean;
  readonly isBotAllowedInProject?: (botId: string, projectKey: string) => boolean;
}): TeamChatTurnRecord {
  const { store, operationId, teamId, threadId, turnId, now, isBotActive, isBotAllowedInProject } =
    options;
  return store.change(operationId, { op: 'retryTurn', teamId, threadId, turnId }, (tx) => {
    const team = loadTeam(tx, teamId);
    if (team.status !== 'active') throw Error('TEAM_INACTIVE');
    const thread = loadThread(tx, teamId, threadId);
    const turns = readTurns(tx, teamId, threadId);
    const prevIdx = turns.findIndex((t) => t.turnId === turnId);
    if (prevIdx < 0) throw Error('TEAM_TURN_NOT_FOUND');
    const prev = turns[prevIdx]!;
    if (prev.status !== 'interrupted' && prev.status !== 'failed') {
      throw Error('TEAM_TURN_NOT_RETRYABLE');
    }
    if (thread.stoppedThroughSequence >= prev.rootSequence) throw Error('STOPPED_BY_USER');
    const updatedTurns = turns.map((t, i) =>
      i === prevIdx
        ? { ...t, status: 'cancelled' as const, reasonCode: 'RETRIED_BY_USER', updatedAt: now }
        : t,
    );
    const cap = Math.min(team.chatLimits.hardLoopCap, TEAM_CHAT_LIMITS.maxHardLoopCap);
    if (countReservedLoopSlots(updatedTurns, prev.rootRequestId) >= cap)
      throw Error('TEAM_LOOP_CAP');
    const member = team.members.find((m) => m.memberKey === prev.memberKey);
    const botProjectOk =
      !member ||
      member.kind !== 'bot' ||
      !thread.projectKey ||
      !isBotAllowedInProject ||
      isBotAllowedInProject(member.botId, thread.projectKey);
    if (!member || (member.kind === 'bot' && (!isBotActive(member.botId) || !botProjectOk))) {
      throw Error('TEAM_MEMBER_REVOKED');
    }
    const nextTurn: TeamChatTurnRecord = {
      turnId: `tturn_${randomUUID()}`,
      threadId,
      teamId,
      rootRequestId: prev.rootRequestId,
      rootSequence: prev.rootSequence,
      sourceMessageId: prev.sourceMessageId,
      memberKey: prev.memberKey,
      ...(member.kind === 'bot' ? { botId: member.botId } : {}),
      triggerKind: 'retry',
      handoffDepth: prev.handoffDepth,
      teamRevision: team.revision,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
    };
    writeTurns(tx, teamId, threadId, [...updatedTurns, nextTurn]);
    tx.write(
      threadMetaKey(teamId, threadId),
      JSON.stringify({ ...thread, stateRevision: thread.stateRevision + 1, updatedAt: now }),
    );
    tx.audit('host.teams.chat', 'team.chat_retried', {
      teamId,
      threadId,
      rootRequestId: prev.rootRequestId,
      memberHash: store.memberHash(teamId, prev.memberKey),
      decision: 'retried',
    });
    return nextTurn;
  });
}

/** 幂等向群聊追加 Swarm / Boards 脱敏摘要卡片（永不触发 Bot 唤醒）。 */
export function commitSummaryDelivery(options: {
  readonly store: TeamStore;
  readonly teamId: string;
  readonly threadId: string;
  readonly deliveryKey: string;
  readonly kind: 'swarm_summary' | 'board_link';
  readonly body: string;
  readonly linkedRunId?: string;
  readonly linkedCardId?: string;
  readonly now: number;
}): { readonly thread: TeamThread; readonly message: TeamMessage } | undefined {
  const { store, teamId, threadId, deliveryKey, kind, body, linkedRunId, linkedCardId, now } =
    options;
  return store.transact((tx) => {
    loadTeam(tx, teamId);
    const thread = loadThread(tx, teamId, threadId);
    const dKey = threadDeliveriesKey(teamId, threadId);
    const existing = parseJsonlWithTailRepair<{ deliveryKey: string }>(tx.read(dKey)).records;
    if (existing.some((d) => d.deliveryKey === deliveryKey)) return undefined;
    const { thread: nextThread, message } = appendThreadMessage(
      tx,
      teamId,
      thread,
      {
        kind,
        rootRequestId: `summary_${deliveryKey}`,
        rootSequence: thread.lastSeq + 1,
        senderKey: 'system',
        senderName: kind === 'swarm_summary' ? 'Swarm' : 'Boards',
        mentionMemberKeys: [],
        handoffDepth: 0,
        body: redactCommonSecrets(body).slice(0, 4000),
        summaryDeliveryKey: deliveryKey,
        ...(linkedRunId ? { linkedRunId } : {}),
        ...(linkedCardId ? { linkedCardId } : {}),
      },
      now,
    );
    tx.write(
      dKey,
      `${[...existing, { deliveryKey, at: now }].map((d) => JSON.stringify(d)).join('\n')}\n`,
    );
    return { thread: nextThread, message };
  });
}

/** 锁内标记回合失败/取消并按 fencingToken 释放跨进程车道租约。 */
export function commitFailTurn(options: {
  readonly store: TeamStore;
  readonly teamId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly fencingToken: number;
  readonly status: 'cancelled' | 'failed';
  readonly reasonCode: string;
  readonly now: number;
}): void {
  const { store, teamId, threadId, turnId, fencingToken, status, reasonCode, now } = options;
  store.transact((tx) => {
    const thread = loadThread(tx, teamId, threadId);
    const turns = readTurns(tx, teamId, threadId);
    const idx = turns.findIndex((t) => t.turnId === turnId);
    if (idx < 0 || turns[idx]!.status !== 'running') return;
    const turn = turns[idx]!;
    releaseLaneLease({ tx, teamId, threadId, memberKey: turn.memberKey, turnId, fencingToken });
    turns[idx] = { ...turn, status, reasonCode, updatedAt: now };
    writeTurns(tx, teamId, threadId, turns);
    if (
      status === 'failed' &&
      /BUDGET|PRICE_UNKNOWN|PAUSED|ARCHIVED|DENIED|REVOKED|LIMIT/i.test(reasonCode)
    ) {
      appendThreadMessage(
        tx,
        teamId,
        thread,
        {
          kind: 'system',
          rootRequestId: turn.rootRequestId,
          rootSequence: turn.rootSequence,
          senderKey: 'system',
          senderName: 'System',
          mentionMemberKeys: [],
          handoffDepth: turn.handoffDepth,
          body: `成员 ${turn.memberKey} 执行受限（${reasonCode}），未生成回复。`,
        },
        now,
      );
      return;
    }
    tx.write(
      threadMetaKey(teamId, threadId),
      JSON.stringify({ ...thread, stateRevision: thread.stateRevision + 1, updatedAt: now }),
    );
  });
}

/** 锁内认领下一条有效排队回合：清理过期跨进程租约、校验持久代次与 Bot 项目交集，跳过失效回合防饿死队列。 */
export function claimNextChatTurn(options: {
  readonly store: TeamStore;
  readonly teamId: string;
  readonly threadId: string;
  readonly ownerHostId: string;
  readonly now: number;
  readonly activeLanes: ReadonlySet<string>;
  readonly isProjectTrusted: (projectKey: string) => boolean;
  readonly isBotActive: (botId: string) => boolean;
  readonly isBotAllowedInProject?: (botId: string, projectKey: string) => boolean;
}) {
  const {
    store,
    teamId,
    threadId,
    ownerHostId,
    now,
    activeLanes,
    isProjectTrusted,
    isBotActive,
    isBotAllowedInProject,
  } = options;
  return store.transact((tx) => {
    const team = loadTeam(tx, teamId);
    if (team.status !== 'active') return undefined;
    const thread = loadThread(tx, teamId, threadId);
    const projectOk =
      !thread.projectKey ||
      (team.allowedProjectKeys.includes(thread.projectKey) && isProjectTrusted(thread.projectKey));
    const turns = readTurns(tx, teamId, threadId);
    let mutated = recoverExpiredLanes({ tx, teamId, threadId, turns, now });

    for (let idx = 0; idx < turns.length; idx++) {
      const turn = turns[idx]!;
      if (turn.status !== 'queued') continue;
      if (activeLanes.has(`${teamId}:${threadId}:${turn.memberKey}`)) continue;
      const member = team.members.find((m) => m.memberKey === turn.memberKey);
      const botProjectOk =
        !member ||
        member.kind !== 'bot' ||
        !thread.projectKey ||
        !isBotAllowedInProject ||
        isBotAllowedInProject(member.botId, thread.projectKey);
      const identityValid =
        Boolean(member) &&
        (member!.kind !== 'bot' ||
          (turn.botId === member!.botId && isBotActive(member!.botId) && botProjectOk));
      const revisionValid = turn.teamRevision === team.revision;

      if (
        !projectOk ||
        !identityValid ||
        !revisionValid ||
        thread.stoppedThroughSequence >= turn.rootSequence
      ) {
        turns[idx] = {
          ...turn,
          status: 'cancelled',
          reasonCode:
            thread.stoppedThroughSequence >= turn.rootSequence
              ? 'STOPPED_BY_USER'
              : !projectOk
                ? 'TEAM_PROJECT_DENIED'
                : 'TEAM_MEMBER_REVOKED',
          updatedAt: now,
        };
        mutated = true;
        continue;
      }

      const lease = acquireLaneLease({
        tx,
        teamId,
        threadId,
        memberKey: turn.memberKey,
        turnId: turn.turnId,
        ownerHostId,
        now,
      });
      if (!lease) continue;

      const running: TeamChatTurnRecord = { ...turn, status: 'running', updatedAt: now };
      turns[idx] = running;
      writeTurns(tx, teamId, threadId, turns);
      const allMsgs = readMessages(tx, teamId, threadId);
      const sourceMsg = allMsgs.find((m) => m.messageId === turn.sourceMessageId);
      const pinnedIds = new Set<string>([
        ...(sourceMsg ? [sourceMsg.messageId] : []),
        ...(sourceMsg?.quoteMessageIds ?? []),
      ]);
      const pinned = allMsgs
        .filter((m) => pinnedIds.has(m.messageId))
        .map((m) => ({ ...m, body: redactCommonSecrets(m.body) }));
      const pinnedBytes = pinned.reduce((sum, m) => sum + Buffer.byteLength(m.body, 'utf8'), 0);
      const remainingBytes = Math.max(0, TEAM_CHAT_LIMITS.maxContextBytes - pinnedBytes);
      const recent = allMsgs
        .slice(-40)
        .filter((m) => !pinnedIds.has(m.messageId))
        .map((m) => ({ ...m, body: redactCommonSecrets(m.body) }));
      const clippedRecent = remainingBytes > 0 ? clipMessagesByBytes(recent, remainingBytes) : [];
      const contextMessages = [...pinned, ...clippedRecent].sort((a, b) => a.seq - b.seq);
      return {
        team,
        thread,
        member: member!,
        turn: running,
        fencingToken: lease.fencingToken,
        contextMessages,
      };
    }

    if (mutated) {
      writeTurns(tx, teamId, threadId, turns);
      tx.write(
        threadMetaKey(teamId, threadId),
        JSON.stringify({ ...thread, stateRevision: thread.stateRevision + 1, updatedAt: now }),
      );
    }
    return undefined;
  });
}

/** 锁内创建只读冻结群聊上下文快照（强制核验团队活跃与项目信任边界）。 */
export function commitCreateSnapshot(options: {
  readonly store: TeamStore;
  readonly operationId: string;
  readonly input: {
    readonly teamId: string;
    readonly threadId: string;
    readonly messageIds: readonly string[];
    readonly projectKey?: string;
  };
  readonly now: number;
  readonly isProjectTrusted: (projectKey: string) => boolean;
}) {
  const { store, operationId, input, now, isProjectTrusted } = options;
  if (input.messageIds.length === 0) throw Error('TEAM_SNAPSHOT_EMPTY');
  return store.change(operationId, { op: 'createSnapshot', ...input }, (tx) => {
    const team = loadTeam(tx, input.teamId);
    if (team.status !== 'active') throw Error('TEAM_INACTIVE');
    const thread = loadThread(tx, input.teamId, input.threadId);
    if (
      thread.projectKey &&
      input.projectKey !== undefined &&
      input.projectKey !== thread.projectKey
    ) {
      throw Error('TEAM_PROJECT_MISMATCH');
    }
    const projectKey = thread.projectKey ?? input.projectKey;
    if (!projectKey) throw Error('TEAM_PROJECT_REQUIRED');
    if (!team.allowedProjectKeys.includes(projectKey) || !isProjectTrusted(projectKey)) {
      throw Error('TEAM_PROJECT_DENIED');
    }
    return buildContextSnapshot(tx, team, thread, projectKey, input.messageIds, now);
  });
}

/** 锁外执行 Triage 轻量路由（8s 超时兜底 + 授权交集过滤 + 一次性 routeGeneration 提交）。 */
export async function executeTriageOutsideLock(options: {
  readonly store: TeamStore;
  readonly team: TeamProfile;
  readonly thread: TeamThread;
  readonly message: TeamMessage;
  readonly routeGeneration: number;
  readonly inflightControllers: Map<
    string,
    { ctrl: AbortController; rootSequence: number; projectKey?: string }
  >;
  readonly isBotActive: (botId: string) => boolean;
  readonly isBotAllowedInProject?: (botId: string, projectKey: string) => boolean;
  readonly routeTriage?: TeamTriageRouter;
  readonly now: () => number;
}): Promise<TeamChatTurnRecord[]> {
  const {
    store,
    team,
    thread,
    message,
    routeGeneration,
    inflightControllers,
    isBotActive,
    isBotAllowedInProject,
    routeTriage,
    now,
  } = options;
  const stillPending = store.transact((tx) =>
    isTriageRoutePending(tx, team.teamId, thread.threadId, message.rootRequestId, routeGeneration),
  );
  if (!stillPending) return [];
  const activeMembers = team.members.filter(
    (m) =>
      m.kind === 'agent' ||
      (isBotActive(m.botId) &&
        (!thread.projectKey ||
          !isBotAllowedInProject ||
          isBotAllowedInProject(m.botId, thread.projectKey))),
  );
  const ctrl = new AbortController();
  const ctrlKey = `${team.teamId}:${thread.threadId}:__triage__:${message.messageId}`;
  inflightControllers.set(ctrlKey, {
    ctrl,
    rootSequence: message.rootSequence,
    projectKey: thread.projectKey,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      ctrl.abort(new Error('TRIAGE_TIMEOUT'));
      reject(new Error('TRIAGE_TIMEOUT'));
    }, TEAM_CHAT_LIMITS.triageTimeoutMs);
  });

  let selectedKeys: string[] = [];
  let hardFailureReason: string | undefined;
  try {
    if (routeTriage) {
      const all = store.transact((tx) => readMessages(tx, team.teamId, thread.threadId));
      const summary = clipMessagesByBytes(
        all.filter((m) => m.messageId !== message.messageId).slice(-12),
        TEAM_CHAT_LIMITS.maxTriageSummaryBytes,
      )
        .map((m) => `[${m.senderName}] ${redactCommonSecrets(m.body)}`)
        .join('\n');
      const picks = await Promise.race([
        routeTriage({
          team,
          thread,
          recentSummary: summary,
          userPrompt: message.body,
          activeMembers,
          signal: ctrl.signal,
        }),
        timeoutPromise,
      ]);
      const activeSet = new Set(activeMembers.map((m) => m.memberKey));
      const cap = Math.min(
        team.chatLimits.maxTriageResponders,
        TEAM_CHAT_LIMITS.maxTriageResponders,
      );
      selectedKeys = [
        ...new Set(picks.map((p) => p.memberKey).filter((k) => activeSet.has(k))),
      ].slice(0, cap);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/BUDGET|PRICE_UNKNOWN|PAUSED|ARCHIVED|DENIED|REVOKED/i.test(msg)) hardFailureReason = msg;
  } finally {
    if (timer) clearTimeout(timer);
    inflightControllers.delete(ctrlKey);
  }

  return commitTriageResult({
    store,
    teamId: team.teamId,
    threadId: thread.threadId,
    message,
    routeGeneration,
    expectedTeamRevision: team.revision,
    selectedKeys,
    hardFailureReason,
    isBotAllowedInProject,
    now: now(),
  });
}
