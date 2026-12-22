import {
  type ViewBlock,
  type ViewCheckpointItem,
  type ViewEvidence,
  type ViewExternalTransport,
  type ViewMessage,
  type ViewTurnMeta,
  selectMessages,
} from '@kiturone/kapibala-host/view-model';
import { aggregateTurnUsage, formatTurnMetaBadge } from '../turn-usage.js';
import {
  type ProjectExternalThreadInput,
  type ProjectNativeThreadInput,
  type ThreadHarnessIdentity,
  type UnifiedApprovalItem,
  type UnifiedProcessStep,
  type UnifiedThreadViewModel,
  type UnifiedTurn,
  buildExternalSessionKey,
  buildNativeSessionKey,
  extractPreviewableCodeBlocks,
  parseSessionKey,
  projectExternalApproval,
  projectNativeApproval,
} from './index.js';
import { indexTurnChanges, summarizeTurnChanges } from './turn-changes.js';
import { projectToolGroup } from './turn-tools.js';

export {
  buildExternalSessionKey,
  buildNativeSessionKey,
  parseSessionKey,
  type ThreadHarnessIdentity,
  type UnifiedApprovalItem,
  type UnifiedProcessStep,
  type UnifiedThreadViewModel,
  type UnifiedTurn,
};

const TRANSPORT_LABELS: Readonly<
  Record<ViewExternalTransport, 'ACP' | 'CLI' | 'App-Server' | 'RPC'>
> = { acp: 'ACP', 'claude-cli': 'CLI', 'codex-app-server': 'App-Server', 'pi-rpc': 'RPC' };

const readPlainUserText = (msg: ViewMessage): string =>
  msg.blocks
    .filter((b) => b.kind === 'text' && !b.skillName)
    .map((b) => b.text)
    .join('\n')
    .trim();
const isSystemText = (text: string): boolean =>
  text.startsWith('<watch-event ') || text.startsWith('<subagent-notification ');

interface CachedUnifiedTurnEntry {
  readonly signature: string;
  readonly hasTools: boolean;
  readonly evidence: ViewEvidence | undefined;
  readonly turn: UnifiedTurn;
}

const MAX_TURN_CACHE_ENTRIES = 512;
const completedTurnCache = new Map<string, CachedUnifiedTurnEntry>();

/**
 * 为已完成的单轮对话构造轻量结构签名，使流式生成期间的历史轮次在 `projectNativeThread` /
 * `projectExternalThread` 重复投影时保持 `UnifiedTurn` 引用稳定，从而让 `React.memo(TurnItem)` 真正命中。
 */
function buildTurnCacheSignature(params: {
  readonly turnOrdinal: number;
  readonly checkpointOrdinal: number | undefined;
  readonly workspaceRoot: string | undefined;
  readonly canRegenerate: boolean;
  readonly canRestoreCheckpoint: boolean;
  readonly userMsg: ViewMessage | undefined;
  readonly assistantMsgs: readonly ViewMessage[];
  readonly expandedMap: Readonly<Record<string, boolean>>;
}): string {
  const parts: string[] = [
    `${params.turnOrdinal}|${params.checkpointOrdinal ?? ''}|${params.workspaceRoot ?? ''}|${Number(params.canRegenerate)}${Number(params.canRestoreCheckpoint)}`,
  ];
  if (params.userMsg) {
    const u = params.userMsg;
    parts.push(`U:${u.id}:${u.state}:${Number(u.persisted)}:${u.blocks.length}`);
    for (const b of u.blocks) {
      parts.push(
        `${b.id}:${b.kind}:${b.state}:${b.revision}:${b.text.length}:${b.skillName ?? ''}:${b.image?.blobSha256 ?? ''}`,
      );
    }
  }
  for (const m of params.assistantMsgs) {
    parts.push(
      `A:${m.id}:${m.state}:${m.blocks.length}:${m.usage?.totalTokens ?? ''}:${m.turnMeta?.agentName ?? ''}:${m.turnMeta?.modelLabel ?? ''}:${m.turnMeta?.effortLabel ?? ''}:${m.turnMeta?.modeLabel ?? ''}`,
    );
    for (const b of m.blocks) {
      const extra =
        b.kind === 'thinking'
          ? params.expandedMap[b.id]
            ? ':E1'
            : ':E0'
          : b.kind === 'tool' && b.tool
            ? `:${b.tool.status}:${b.tool.durationMs ?? ''}:${b.tool.outputBytes ?? ''}:${b.tool.result?.length ?? ''}:${b.tool.artifacts?.length ?? ''}:${b.tool.attachments?.length ?? ''}`
            : '';
      parts.push(`${b.id}:${b.kind}:${b.state}:${b.revision}:${b.text.length}${extra}`);
    }
  }
  return parts.join('\u001f');
}

export function buildUnifiedTurns(
  messages: readonly ViewMessage[],
  expandedMap: Readonly<Record<string, boolean>>,
  opts: {
    readonly sessionKey: string;
    readonly workspaceRoot?: string;
    readonly evidence?: ViewEvidence;
    readonly isIdleOrFailed: boolean;
    readonly canRegenerateSession: boolean;
    readonly canForkOrCheckpoint: boolean;
    readonly checkpoints?: readonly ViewCheckpointItem[];
  },
): UnifiedTurn[] {
  const buckets: Array<{
    id: string;
    userMsg?: ViewMessage;
    userTurnIndex?: number;
    assistantMsgs: ViewMessage[];
  }> = [];
  let userTurnCounter = 0;
  for (const message of messages) {
    if (message.role === 'user')
      buckets.push({
        id: message.id,
        userMsg: message,
        userTurnIndex: userTurnCounter++,
        assistantMsgs: [],
      });
    else if (message.role === 'assistant') {
      const last = buckets.at(-1);
      if (last) last.assistantMsgs.push(message);
      else buckets.push({ id: message.id, assistantMsgs: [message] });
    }
  }
  let lastRealUserIdx = -1;
  buckets.forEach((b, idx) => {
    if (b.userMsg && !isSystemText(readPlainUserText(b.userMsg))) lastRealUserIdx = idx;
  });

  const checkpoints = new Map(opts.checkpoints?.map((cp) => [cp.ordinal, cp]));
  const changes = indexTurnChanges(opts.evidence);
  return buckets.map((bucket, idx) => {
    const state: UnifiedTurn['state'] = bucket.assistantMsgs.some((m) => m.state === 'streaming')
      ? 'streaming'
      : bucket.assistantMsgs.some((m) => m.state === 'interrupted')
        ? 'interrupted'
        : 'completed';
    const checkpoint =
      bucket.userTurnIndex === undefined ? undefined : checkpoints.get(bucket.userTurnIndex);
    const checkpointOrdinal = checkpoint?.ordinal;
    const userText = bucket.userMsg ? readPlainUserText(bucket.userMsg) : '';
    const userIsSystemEvent = bucket.userMsg ? isSystemText(userText) : false;
    const canRegenerate =
      opts.canRegenerateSession && opts.isIdleOrFailed && idx === lastRealUserIdx;
    const canRestoreCheckpoint =
      opts.canForkOrCheckpoint &&
      opts.isIdleOrFailed &&
      checkpointOrdinal !== undefined &&
      Boolean(bucket.userMsg && !userIsSystemEvent && bucket.userMsg.persisted);

    const isCacheable = state !== 'streaming' && bucket.userMsg?.state !== 'streaming';
    const cacheKey = `${opts.sessionKey}::${bucket.id}`;
    let cacheSig: string | undefined;
    if (isCacheable) {
      cacheSig = buildTurnCacheSignature({
        turnOrdinal: idx + 1,
        checkpointOrdinal,
        workspaceRoot: opts.workspaceRoot,
        canRegenerate,
        canRestoreCheckpoint,
        userMsg: bucket.userMsg,
        assistantMsgs: bucket.assistantMsgs,
        expandedMap,
      });
      if (checkpoint)
        cacheSig += `|${checkpoint.endTree}|${checkpoint.changedFilesCount}|${checkpoint.additions}|${checkpoint.deletions}`;
      const cached = completedTurnCache.get(cacheKey);
      if (
        cached &&
        cached.signature === cacheSig &&
        (!cached.hasTools || cached.evidence === opts.evidence)
      ) {
        return cached.turn;
      }
    }

    const userImages = bucket.userMsg
      ? bucket.userMsg.blocks.flatMap((b) => (b.kind === 'image' && b.image ? [b.image] : []))
      : [];
    const userMessage: UnifiedTurn['userMessage'] = bucket.userMsg
      ? {
          id: bucket.userMsg.id,
          text: userText,
          skillNames: bucket.userMsg.blocks.flatMap((b) =>
            b.kind === 'text' && b.skillName ? [b.skillName] : [],
          ),
          ...(userImages.length > 0 ? { images: userImages } : {}),
          state: bucket.userMsg.state,
          persisted: bucket.userMsg.persisted,
          isSystemEvent: userIsSystemEvent,
        }
      : undefined;

    const processSteps: UnifiedProcessStep[] = [];
    const proseBlocks: UnifiedTurn['proseBlocks'][number][] = [];
    const streamItems: UnifiedTurn['streamItems'][number][] = [];
    let pendingTools: ViewBlock[] = [];
    let hasTools = false;
    const flushTools = () => {
      if (pendingTools.length === 0) return;
      hasTools = true;
      const step = projectToolGroup(
        `group:${pendingTools[0]?.id ?? 'tools'}`,
        pendingTools,
        opts.workspaceRoot,
        opts.evidence,
        changes,
      );
      processSteps.push(step);
      streamItems.push({ kind: 'process', step });
      pendingTools = [];
    };

    for (const block of bucket.assistantMsgs.flatMap((m) => m.blocks)) {
      if (block.kind === 'tool') {
        pendingTools.push(block);
        continue;
      }
      flushTools();
      if (block.kind === 'thinking') {
        const step: UnifiedProcessStep = {
          id: block.id,
          kind: 'thinking',
          text: block.text,
          state: block.state,
          expanded: expandedMap[block.id] ?? block.state === 'streaming',
        };
        processSteps.push(step);
        streamItems.push({ kind: 'process', step });
      } else if (block.kind === 'text' && block.text.trim().length > 0) {
        const prose: UnifiedTurn['proseBlocks'][number] = {
          id: block.id,
          text: block.text,
          state: block.state,
          previewableCodeBlocks: extractPreviewableCodeBlocks(block.id, block.text, block.state),
        };
        proseBlocks.push(prose);
        streamItems.push({ kind: 'prose', block: prose });
      }
    }
    flushTools();

    const turnMeta: ViewTurnMeta | undefined = [...bucket.assistantMsgs]
      .reverse()
      .find((m) => Boolean(m.turnMeta))?.turnMeta;

    const turn: UnifiedTurn = {
      id: bucket.id,
      turnOrdinal: idx + 1,
      checkpointOrdinal,
      changes: summarizeTurnChanges(processSteps, changes, checkpoint, opts.workspaceRoot),
      userMessage,
      processSteps,
      proseBlocks,
      streamItems,
      state,
      turnMeta,
      turnMetaBadge: formatTurnMetaBadge(bucket.assistantMsgs),
      usage: aggregateTurnUsage(bucket.assistantMsgs),
      canRegenerate,
      canRestoreCheckpoint,
    };

    if (isCacheable && cacheSig !== undefined) {
      if (completedTurnCache.size >= MAX_TURN_CACHE_ENTRIES) {
        const oldestKey = completedTurnCache.keys().next().value;
        if (oldestKey !== undefined) completedTurnCache.delete(oldestKey);
      }
      completedTurnCache.set(cacheKey, {
        signature: cacheSig,
        hasTools: hasTools || !!checkpoint,
        evidence: hasTools || checkpoint ? opts.evidence : undefined,
        turn,
      });
    }

    return turn;
  });
}

function resolveDiffSummary(
  explicit: { readonly additions: number; readonly deletions: number } | undefined,
  evidence: ViewEvidence | undefined,
): { readonly additions: number; readonly deletions: number } | undefined {
  const source = explicit ?? evidence?.summary;
  if (!source || (source.additions === 0 && source.deletions === 0)) return undefined;
  return { additions: source.additions, deletions: source.deletions };
}

/** 将本地自研 Core 会话状态纯函数投影为 `UnifiedThreadViewModel`。 */
export function projectNativeThread(input: ProjectNativeThreadInput): UnifiedThreadViewModel {
  const approvals = (input.approvals ?? [])
    .filter(
      (a) =>
        a.workspaceId === input.workspaceId &&
        (a.conversationId === input.conversationId ||
          (Boolean(input.sessionId) &&
            (a.sessionId === input.sessionId ||
              a.subagentOrigin?.parentSessionId === input.sessionId))),
    )
    .map((a) => projectNativeApproval(a, input.workspaceRoot));
  const opPhase = input.presentation.operation?.phase ?? 'idle';
  const phase: UnifiedThreadViewModel['phase'] =
    approvals.length > 0
      ? 'waiting_approval'
      : opPhase === 'cancelling'
        ? 'cancelling'
        : opPhase === 'running' || opPhase === 'settling'
          ? 'running'
          : input.presentation.operation?.result === 'failed'
            ? 'failed'
            : 'idle';
  const worktreeMissing = Boolean(input.worktree?.missing);
  const canFork = !worktreeMissing && (input.canForkOrCheckpoint ?? true);
  const sessionKey = buildNativeSessionKey(input.workspaceId, input.conversationId);
  const turns = buildUnifiedTurns(selectMessages(input.presentation), input.presentation.expanded, {
    sessionKey,
    workspaceRoot: input.workspaceRoot,
    evidence: input.evidence,
    isIdleOrFailed: phase === 'idle' || phase === 'failed',
    canRegenerateSession: !worktreeMissing,
    canForkOrCheckpoint: canFork,
    checkpoints: input.checkpoints,
  });
  return {
    sessionKey,
    workspaceId: input.workspaceId,
    workspaceName: input.workspaceName,
    title: input.title?.trim() || '未命名对话',
    phase,
    harness: {
      kind: 'native',
      id: 'kapibala-core',
      label: input.agentLabel?.trim() || 'Kapibala',
      resumable: true,
      worktreeBranch: input.worktree?.branch,
    },
    turns,
    approvals,
    ...(input.pendingQuestion ? { pendingQuestion: input.pendingQuestion } : {}),
    retryStatus: input.presentation.retryStatus,
    worktree: input.worktree,
    todos: input.presentation.todos,
    activeWatchesCount: input.activeWatchesCount ?? 0,
    diffSummary: resolveDiffSummary(input.diffSummary, input.evidence),
    evidence: input.evidence,
    notices: input.presentation.notices,
    capabilities: {
      canContinue: !worktreeMissing,
      canSwitchRole: !worktreeMissing,
      canSwitchPermissionMode: !worktreeMissing,
      canForkOrCheckpoint: canFork,
      externalConfigCategories: [],
    },
  };
}

/** 将四类外部代理快照（`acp / claude-cli / codex-app-server / pi-rpc`）纯函数投影为同一 `UnifiedThreadViewModel`。 */
export function projectExternalThread(input: ProjectExternalThreadInput): UnifiedThreadViewModel {
  const { session } = input.snapshot;
  const effectiveRoot = input.workspaceRoot || session.workspaceRoot;
  const approvals = input.snapshot.approvals.map((a) => projectExternalApproval(a, effectiveRoot));
  const phase: UnifiedThreadViewModel['phase'] =
    approvals.length > 0 || session.status === 'waiting_approval'
      ? 'waiting_approval'
      : session.status;
  const categories = Array.from(
    new Set((input.snapshot.configOptions ?? []).map((opt) => opt.category)),
  );
  const sessionKey = buildExternalSessionKey(session.id);
  const turns = buildUnifiedTurns(
    input.snapshot.messages,
    {},
    {
      sessionKey,
      workspaceRoot: effectiveRoot,
      evidence: input.evidence,
      isIdleOrFailed: phase === 'idle' || phase === 'failed' || phase === 'ended',
      canRegenerateSession: false,
      canForkOrCheckpoint: false,
    },
  );
  return {
    sessionKey,
    workspaceId: input.workspaceId,
    workspaceName: input.workspaceName,
    title: session.title.trim() || `${session.harnessName} 会话`,
    phase,
    harness: {
      kind: 'external',
      id: session.harnessId,
      label: session.harnessName,
      transportLabel: TRANSPORT_LABELS[session.transport],
      resumable: session.resumable,
      worktreeBranch: input.worktree?.branch,
    },
    turns,
    approvals,
    worktree: input.worktree,
    todos: input.snapshot.plan,
    activeWatchesCount: 0,
    diffSummary: resolveDiffSummary(input.diffSummary, input.evidence),
    evidence: input.evidence,
    notices: input.snapshot.notices,
    capabilities: {
      canContinue: session.canContinue,
      canSwitchRole: false,
      canSwitchPermissionMode: categories.includes('mode'),
      canForkOrCheckpoint: false,
      externalConfigCategories: categories,
    },
  };
}
