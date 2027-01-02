import { createHash, randomUUID } from 'node:crypto';
import {
  TEAM_CHAT_LIMITS,
  type TeamRuleMember,
  computeContiguousSeenSeq,
  countReservedLoopSlots,
  planHandoffMentions,
} from '@kiturone/kapibala';
import { redactCommonSecrets } from '../redaction.js';
import {
  acquireLaneLease,
  claimTriageRoute,
  finishTriageRoute,
  recoverExpiredLanes,
  releaseLaneLease,
} from './chat-lanes.js';
import { loadTeam } from './profiles.js';
import {
  type TeamStore,
  type TeamTransaction,
  assertTeamId,
  assertThreadId,
  parseJsonlWithTailRepair,
} from './store.js';
import type {
  TeamChatTurnRecord,
  TeamMemberRef,
  TeamMessage,
  TeamProfile,
  TeamThread,
  TeamThreadContextSnapshot,
} from './types.js';

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export function threadMetaKey(teamId: string, threadId: string): string {
  return `${assertTeamId(teamId)}/threads/${assertThreadId(threadId)}/meta.json`;
}
export function threadMessagesKey(teamId: string, threadId: string): string {
  return `${assertTeamId(teamId)}/threads/${assertThreadId(threadId)}/messages.jsonl`;
}
export function threadTurnsKey(teamId: string, threadId: string): string {
  return `${assertTeamId(teamId)}/threads/${assertThreadId(threadId)}/turns.jsonl`;
}
export function threadDeliveriesKey(teamId: string, threadId: string): string {
  return `${assertTeamId(teamId)}/threads/${assertThreadId(threadId)}/deliveries.jsonl`;
}
export function threadsIndexKey(teamId: string): string {
  return `${assertTeamId(teamId)}/threads/index.json`;
}

export function loadThread(tx: TeamTransaction, teamId: string, threadId: string): TeamThread {
  const raw = tx.read(threadMetaKey(teamId, threadId));
  if (!raw) throw Error('TEAM_THREAD_NOT_FOUND');
  return JSON.parse(raw) as TeamThread;
}

export function readMessages(tx: TeamTransaction, teamId: string, threadId: string): TeamMessage[] {
  const key = threadMessagesKey(teamId, threadId);
  const parsed = parseJsonlWithTailRepair<TeamMessage>(tx.read(key));
  if (parsed.repairedRaw !== undefined) tx.write(key, parsed.repairedRaw);
  return parsed.records;
}

export function readTurns(
  tx: TeamTransaction,
  teamId: string,
  threadId: string,
): TeamChatTurnRecord[] {
  const key = threadTurnsKey(teamId, threadId);
  const parsed = parseJsonlWithTailRepair<TeamChatTurnRecord>(tx.read(key));
  if (parsed.repairedRaw !== undefined) tx.write(key, parsed.repairedRaw);
  return parsed.records;
}

export function writeTurns(
  tx: TeamTransaction,
  teamId: string,
  threadId: string,
  turns: readonly TeamChatTurnRecord[],
): void {
  const content = turns.map((t) => JSON.stringify(t)).join('\n');
  tx.write(threadTurnsKey(teamId, threadId), content ? `${content}\n` : '');
}

export function appendThreadMessage(
  tx: TeamTransaction,
  teamId: string,
  thread: TeamThread,
  input: Omit<TeamMessage, 'messageId' | 'threadId' | 'teamId' | 'seq' | 'createdAt'>,
  now: number,
): { readonly thread: TeamThread; readonly message: TeamMessage } {
  const existing = readMessages(tx, teamId, thread.threadId);
  const seq = thread.lastSeq + 1;
  const message: TeamMessage = {
    ...input,
    messageId: `tmsg_${randomUUID()}`,
    threadId: thread.threadId,
    teamId,
    seq,
    createdAt: now,
  };
  const nextRaw = `${[...existing, message].map((m) => JSON.stringify(m)).join('\n')}\n`;
  tx.write(threadMessagesKey(teamId, thread.threadId), nextRaw);
  const nextThread: TeamThread = {
    ...thread,
    lastSeq: seq,
    stateRevision: thread.stateRevision + 1,
    updatedAt: now,
  };
  tx.write(threadMetaKey(teamId, thread.threadId), JSON.stringify(nextThread));
  return { thread: nextThread, message };
}

export function clipMessagesByBytes(
  messages: readonly TeamMessage[],
  maxBytes: number,
): TeamMessage[] {
  const picked: TeamMessage[] = [];
  let bytes = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const size = Buffer.byteLength(m.body, 'utf8') + 128;
    if (bytes + size > maxBytes && picked.length > 0) break;
    picked.unshift(m);
    bytes += size;
  }
  return picked;
}

export function enqueueChatTurns(
  tx: TeamTransaction,
  team: TeamProfile,
  thread: TeamThread,
  existingTurns: TeamChatTurnRecord[],
  sourceMessage: TeamMessage,
  memberKeys: readonly string[],
  triggerKind: TeamChatTurnRecord['triggerKind'],
  now: number,
): TeamChatTurnRecord[] {
  const cap = Math.min(team.chatLimits.hardLoopCap, TEAM_CHAT_LIMITS.maxHardLoopCap);
  const used = countReservedLoopSlots(existingTurns, sourceMessage.rootRequestId);
  const remaining = Math.max(0, cap - used);
  const created: TeamChatTurnRecord[] = [];
  const nextDepth = triggerKind === 'handoff' ? sourceMessage.handoffDepth + 1 : 0;

  for (const key of memberKeys.slice(0, remaining)) {
    const member = team.members.find((m) => m.memberKey === key);
    if (!member) continue;
    const rec: TeamChatTurnRecord = {
      turnId: `tturn_${randomUUID()}`,
      threadId: thread.threadId,
      teamId: team.teamId,
      rootRequestId: sourceMessage.rootRequestId,
      rootSequence: sourceMessage.rootSequence,
      sourceMessageId: sourceMessage.messageId,
      memberKey: key,
      ...(member.kind === 'bot' ? { botId: member.botId } : {}),
      triggerKind,
      handoffDepth: nextDepth,
      teamRevision: team.revision,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
    };
    existingTurns.push(rec);
    created.push(rec);
  }
  writeTurns(tx, team.teamId, thread.threadId, existingTurns);
  return created;
}

export function buildContextSnapshot(
  tx: TeamTransaction,
  team: TeamProfile,
  thread: TeamThread,
  projectKey: string,
  messageIds: readonly string[],
  now: number,
): TeamThreadContextSnapshot {
  const idSet = new Set(messageIds);
  const picked = readMessages(tx, team.teamId, thread.threadId).filter((m) =>
    idSet.has(m.messageId),
  );
  if (picked.length === 0) throw Error('TEAM_SNAPSHOT_EMPTY');
  if (picked.length !== idSet.size) throw Error('TEAM_SNAPSHOT_MESSAGE_MISSING');
  const lines = picked.map((m) => `[${m.senderName} #${m.seq}] ${redactCommonSecrets(m.body)}`);
  let excerpt = lines.join('\n\n');
  if (Buffer.byteLength(excerpt, 'utf8') > TEAM_CHAT_LIMITS.maxSnapshotBytes) {
    let out = '';
    let bytes = 0;
    for (const ch of excerpt) {
      const b = Buffer.byteLength(ch, 'utf8');
      if (bytes + b > TEAM_CHAT_LIMITS.maxSnapshotBytes) break;
      out += ch;
      bytes += b;
    }
    excerpt = out;
  }
  const snapshotId = `tsnap_${randomUUID()}`;
  const snapshot: TeamThreadContextSnapshot = {
    schemaVersion: 1,
    snapshotId,
    teamId: team.teamId,
    threadId: thread.threadId,
    projectKey,
    teamRevision: team.revision,
    messageIds: picked.map((m) => m.messageId),
    contentDigest: sha256(excerpt),
    excerpt,
    createdAt: now,
  };
  tx.write(`${team.teamId}/snapshots/${snapshotId}.json`, JSON.stringify(snapshot));
  return snapshot;
}

/** 锁内结算成员回合：二次核验授权代次与 Stop 水位、追加消息、触发 @ 接力并推进连续水位。 */
export function commitCompletedTurn(options: {
  readonly store: TeamStore;
  readonly teamId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly fencingToken: number;
  readonly body: string;
  readonly now: number;
  readonly isProjectTrusted: (projectKey: string) => boolean;
  readonly isBotActive: (botId: string) => boolean;
  readonly isBotAllowedInProject?: (botId: string, projectKey: string) => boolean;
  readonly toRuleMembers: (
    members: readonly TeamMemberRef[],
    projectKey?: string,
  ) => TeamRuleMember[];
}): { readonly thread: TeamThread; readonly message: TeamMessage } | undefined {
  const {
    store,
    teamId,
    threadId,
    turnId,
    fencingToken,
    body,
    now,
    isProjectTrusted,
    isBotActive,
    isBotAllowedInProject,
    toRuleMembers,
  } = options;
  return store.transact((tx) => {
    const team = loadTeam(tx, teamId);
    const thread = loadThread(tx, teamId, threadId);
    const turns = readTurns(tx, teamId, threadId);
    const idx = turns.findIndex((t) => t.turnId === turnId);
    if (idx < 0 || turns[idx]!.status !== 'running') return undefined;
    const turn = turns[idx]!;
    releaseLaneLease({ tx, teamId, threadId, memberKey: turn.memberKey, turnId, fencingToken });
    const member = team.members.find((m) => m.memberKey === turn.memberKey);
    const projectOk =
      !thread.projectKey ||
      (team.allowedProjectKeys.includes(thread.projectKey) && isProjectTrusted(thread.projectKey));
    const botProjectOk =
      !member ||
      member.kind !== 'bot' ||
      !thread.projectKey ||
      !isBotAllowedInProject ||
      isBotAllowedInProject(member.botId, thread.projectKey);
    if (
      team.status !== 'active' ||
      turn.teamRevision !== team.revision ||
      !projectOk ||
      !botProjectOk ||
      !member ||
      (member.kind === 'bot' && (turn.botId !== member.botId || !isBotActive(member.botId))) ||
      thread.stoppedThroughSequence >= turn.rootSequence
    ) {
      turns[idx] = {
        ...turn,
        status: 'cancelled',
        reasonCode: 'REVOKED_OR_STOPPED_BEFORE_COMMIT',
        updatedAt: now,
      };
      writeTurns(tx, teamId, threadId, turns);
      return undefined;
    }
    const { thread: msgThread, message } = appendThreadMessage(
      tx,
      teamId,
      thread,
      {
        kind: 'bot',
        rootRequestId: turn.rootRequestId,
        rootSequence: turn.rootSequence,
        senderKey: member.memberKey,
        ...(member.kind === 'bot' ? { senderBotId: member.botId } : {}),
        senderName: member.roleTitle || member.handle,
        mentionMemberKeys: [],
        handoffDepth: turn.handoffDepth,
        body: body.trim(),
      },
      now,
    );
    turns[idx] = {
      ...turn,
      status: 'succeeded',
      outputMessageId: message.messageId,
      updatedAt: now,
    };
    const handoff = planHandoffMentions({
      rootRequestId: turn.rootRequestId,
      rootSequence: turn.rootSequence,
      stoppedThroughSequence: msgThread.stoppedThroughSequence,
      sourceMessageId: message.messageId,
      senderMemberKey: member.memberKey,
      currentDepth: turn.handoffDepth,
      maxHandoffDepth: team.chatLimits.maxHandoffDepth,
      hardLoopCap: team.chatLimits.hardLoopCap,
      body: message.body,
      members: toRuleMembers(team.members, msgThread.projectKey),
      existingTurns: turns,
    });
    let latestThread = msgThread;
    if (handoff.targets.length > 0) {
      enqueueChatTurns(tx, team, msgThread, turns, message, handoff.targets, 'handoff', now);
    } else {
      writeTurns(tx, teamId, threadId, turns);
      if (handoff.stopReason === 'DEPTH_LIMIT' || handoff.stopReason === 'LOOP_CAP') {
        const notice =
          handoff.stopReason === 'DEPTH_LIMIT'
            ? '已达群聊接力深度上限，停止自动唤醒；如需继续请手动 @ 成员。'
            : '已达本轮群聊硬发言上限，停止自动唤醒；如需继续请发起新消息。';
        latestThread = appendThreadMessage(
          tx,
          teamId,
          msgThread,
          {
            kind: 'system',
            rootRequestId: turn.rootRequestId,
            rootSequence: turn.rootSequence,
            senderKey: 'system',
            senderName: 'System',
            mentionMemberKeys: [],
            handoffDepth: turn.handoffDepth,
            body: notice,
          },
          now,
        ).thread;
      }
    }
    const nextWatermark = computeContiguousSeenSeq(
      turns,
      member.memberKey,
      latestThread.memberContiguousSeenSeq[member.memberKey] ?? 0,
    );
    const finalThread: TeamThread = {
      ...latestThread,
      memberContiguousSeenSeq: {
        ...latestThread.memberContiguousSeenSeq,
        [member.memberKey]: nextWatermark,
      },
    };
    tx.write(threadMetaKey(teamId, threadId), JSON.stringify(finalThread));
    return { thread: finalThread, message };
  });
}

/** 锁内写入 Triage 路由结果或降级 Lead / 硬预算系统回执。 */
export function commitTriageResult(options: {
  readonly store: TeamStore;
  readonly teamId: string;
  readonly threadId: string;
  readonly message: TeamMessage;
  readonly routeGeneration: number;
  readonly expectedTeamRevision: number;
  readonly selectedKeys: readonly string[];
  readonly hardFailureReason?: string;
  readonly isBotAllowedInProject?: (botId: string, projectKey: string) => boolean;
  readonly now: number;
}): TeamChatTurnRecord[] {
  const {
    store,
    teamId,
    threadId,
    message,
    routeGeneration,
    expectedTeamRevision,
    selectedKeys,
    hardFailureReason,
    isBotAllowedInProject,
    now,
  } = options;
  return store.transact((tx) => {
    if (!finishTriageRoute(tx, teamId, threadId, message.rootRequestId, routeGeneration, now)) {
      return [];
    }
    const latestTeam = loadTeam(tx, teamId);
    const latestThread = loadThread(tx, teamId, threadId);
    const currentMode = latestThread.dispatchMode ?? latestTeam.defaultChatDispatchMode;
    if (
      latestTeam.status !== 'active' ||
      latestTeam.revision !== expectedTeamRevision ||
      latestThread.archived ||
      currentMode !== 'triage' ||
      latestThread.stoppedThroughSequence >= message.rootSequence
    ) {
      return [];
    }
    if (hardFailureReason) {
      appendThreadMessage(
        tx,
        teamId,
        latestThread,
        {
          kind: 'system',
          rootRequestId: message.rootRequestId,
          rootSequence: message.rootSequence,
          senderKey: 'system',
          senderName: 'System',
          mentionMemberKeys: [],
          handoffDepth: 0,
          body: `群聊调度受限（${hardFailureReason}），未发起成员响应。`,
        },
        now,
      );
      return [];
    }
    const validSelected = selectedKeys.filter((k) => {
      const m = latestTeam.members.find((item) => item.memberKey === k);
      if (!m) return false;
      if (m.kind === 'bot' && latestThread.projectKey && isBotAllowedInProject) {
        return isBotAllowedInProject(m.botId, latestThread.projectKey);
      }
      return true;
    });
    const fallback = validSelected.length === 0;
    const targets = fallback ? [latestTeam.leadMemberKey] : validSelected;
    const created = enqueueChatTurns(
      tx,
      latestTeam,
      latestThread,
      readTurns(tx, teamId, threadId),
      message,
      targets,
      fallback ? 'lead_default' : 'triage',
      now,
    );
    tx.audit('host.teams.chat', 'team.chat_routed', {
      teamId,
      threadId,
      rootRequestId: message.rootRequestId,
      dispatchMode: 'triage',
      decision: fallback ? 'fallback_lead' : 'triage_selected',
    });
    return created;
  });
}

/** 锁内写入用户消息并按 A(lead_only)/B(triage) 规则决定立即入队还是锁外路由。 */
export function prepareHumanPost(options: {
  readonly store: TeamStore;
  readonly operationId: string;
  readonly ownerHostId?: string;
  readonly input: {
    readonly teamId: string;
    readonly threadId: string;
    readonly body: string;
    readonly mentionMemberKeys?: readonly string[];
    readonly quoteMessageIds?: readonly string[];
  };
  readonly now: number;
  readonly isProjectTrusted: (projectKey: string) => boolean;
  readonly toRuleMembers: (
    members: readonly TeamMemberRef[],
    projectKey?: string,
  ) => TeamRuleMember[];
  readonly resolveExplicitMentions: typeof import('@kiturone/kapibala').resolveExplicitMentions;
}) {
  const {
    store,
    operationId,
    ownerHostId,
    input,
    now,
    isProjectTrusted,
    toRuleMembers,
    resolveExplicitMentions,
  } = options;
  const body = input.body.trim();
  const { result, replayed } = store.changeWithStatus(
    operationId,
    { op: 'postHuman', ...input },
    (tx) => {
      const team = loadTeam(tx, input.teamId);
      if (team.status !== 'active') throw Error('TEAM_INACTIVE');
      const thread = loadThread(tx, input.teamId, input.threadId);
      if (thread.archived) throw Error('TEAM_THREAD_ARCHIVED');
      if (
        thread.projectKey &&
        (!team.allowedProjectKeys.includes(thread.projectKey) ||
          !isProjectTrusted(thread.projectKey))
      ) {
        throw Error('TEAM_PROJECT_DENIED');
      }
      const ruleMembers = toRuleMembers(team.members, thread.projectKey);
      const resolved = resolveExplicitMentions({
        senderKind: 'human',
        body,
        structuredMemberKeys: input.mentionMemberKeys,
        members: ruleMembers,
      });
      if (!resolved.ok) throw Error(resolved.code);
      const rootRequestId = `req_${randomUUID()}`;
      const { thread: nextThread, message } = appendThreadMessage(
        tx,
        input.teamId,
        thread,
        {
          kind: 'human',
          rootRequestId,
          rootSequence: thread.lastSeq + 1,
          senderKey: 'owner',
          senderName: 'Owner',
          mentionMemberKeys: resolved.memberKeys,
          ...(input.quoteMessageIds?.length ? { quoteMessageIds: input.quoteMessageIds } : {}),
          handoffDepth: 0,
          body,
        },
        now,
      );
      const mode = nextThread.dispatchMode ?? team.defaultChatDispatchMode;
      const turns = readTurns(tx, input.teamId, input.threadId);
      let createdTurns: TeamChatTurnRecord[] = [];
      let needsTriage = false;
      let routeGeneration: number | undefined;
      if (resolved.memberKeys.length > 0) {
        createdTurns = enqueueChatTurns(
          tx,
          team,
          nextThread,
          turns,
          message,
          resolved.memberKeys,
          resolved.isAll ? 'all' : 'mention',
          now,
        );
      } else if (mode === 'lead_only') {
        const leadActive = ruleMembers.find((m) => m.memberKey === team.leadMemberKey && m.active);
        if (leadActive) {
          createdTurns = enqueueChatTurns(
            tx,
            team,
            nextThread,
            turns,
            message,
            [team.leadMemberKey],
            'lead_default',
            now,
          );
        } else {
          appendThreadMessage(
            tx,
            input.teamId,
            nextThread,
            {
              kind: 'system',
              rootRequestId,
              rootSequence: message.rootSequence,
              senderKey: 'system',
              senderName: 'System',
              mentionMemberKeys: [],
              handoffDepth: 0,
              body: '团队负责人当前不可用，无法自动响应，请恢复负责人或显式 @ 其他成员。',
            },
            now,
          );
        }
      } else {
        needsTriage = true;
        routeGeneration = claimTriageRoute(tx, input.teamId, input.threadId, rootRequestId, now, {
          ownerHostId,
          teamRevision: team.revision,
        })?.routeGeneration;
      }
      tx.audit('host.teams.chat', 'team.chat_posted', {
        teamId: input.teamId,
        threadId: input.threadId,
        rootRequestId,
        seq: message.seq,
        dispatchMode: mode,
        decision: needsTriage ? 'triage_pending' : 'enqueued',
      });
      return { team, thread: nextThread, message, createdTurns, needsTriage, routeGeneration };
    },
  );
  return { ...result, replayed };
}
