import type {
  ViewCheckpointItem,
  ViewFileDiff,
  ViewTool,
} from '@kiturone/kapibala-host/view-model';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DesktopAPI } from '../../shared/contracts.js';
import {
  CONTEXT_TAB_ID,
  buildDraftScopeKey,
  selectSessionWorkbench,
  useSessionStore,
  useShellStore,
} from '../stores/index.js';
import { buildFileReferenceChip } from '../surfaces/composer/index.js';
import type {
  DiffReviewFindingDisposition,
  DiffReviewFindingItem,
  DiffScopeMode,
  FileLineSelection,
  WorkbenchStageProps,
} from '../surfaces/workbench/index.js';
import { refreshSwarmDelivery } from './SwarmDelivery.js';
import { failureMessage } from './desktop-helpers.js';
import { useContextInspection } from './useContextInspection.js';
import type { useDesktopRuntime } from './useDesktopRuntime.js';
import { useSessionPreviewFiles } from './useSessionPreviewFiles.js';
import { buildWorkbenchTerminalProps } from './workbench-terminal-props.js';

/** 会话工作台接入运行数据；可信工作区首页复用同一文件文档工作区（launchpad 变体）。 */
export function useWorkbenchController(
  api: DesktopAPI,
  rt: ReturnType<typeof useDesktopRuntime>,
  onOpenDelegationConversation: (childSessionId: string, workspaceId: string) => void,
  reviewOptions?: {
    readonly reviewFindings?: readonly DiffReviewFindingItem[];
    readonly onDispositionFinding?: (
      findingId: string,
      disposition: DiffReviewFindingDisposition,
    ) => void;
  },
): WorkbenchStageProps | undefined {
  const sessionKey = rt.activeThread?.sessionKey ?? null;
  const wbState = useShellStore((state) => selectSessionWorkbench(state, sessionKey));

  const [diffScope, setDiffScope] = useState<DiffScopeMode>('session');
  const [selectedCpOrdinal, setSelectedCpOrdinal] = useState<number | undefined>(undefined);
  const [checkpoints, setCheckpoints] = useState<readonly ViewCheckpointItem[]>([]);
  const [diffFiles, setDiffFiles] = useState<readonly ViewFileDiff[]>([]);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [diffRefreshTick, setDiffRefreshTick] = useState(0);
  const [selectedShellBySession, setSelectedShellBySession] = useState<Record<string, string>>({});
  const [terminalRestartGen, setTerminalRestartGen] = useState<Record<string, number>>({});

  const workspaceId = sessionKey
    ? (rt.activeExternal?.workspaceId ?? rt.opened?.workspaceId ?? rt.workspace?.id)
    : rt.workspace?.id;
  const activeWorktree = rt.activeThread?.worktree;
  const activeWorktreeId = activeWorktree?.id;
  /* 稳定工作台回调身份：防止流式增量/终端输出重渲染触发 PreviewTab 重复重载 iframe 或 FileSourceView 反复读盘。 */
  const onCreatePreviewUrl = useCallback(
    (doc: Parameters<DesktopAPI['preview']['url']>[0]) => api.preview.url(doc),
    [api],
  );
  const onLoadPreviewFile = useCallback(
    (p: Parameters<DesktopAPI['preview']['file']>[0]) => api.preview.file(p),
    [api],
  );
  const onOpenExternal = useCallback((url: string) => api.app.openExternal(url), [api]);
  const onSearchFiles = useCallback(
    (query: string) =>
      api.workspace.listFiles({
        workspaceId: workspaceId ?? '',
        query,
        ...(activeWorktreeId ? { worktreeId: activeWorktreeId } : {}),
      }),
    [api, workspaceId, activeWorktreeId],
  );
  const onReadFile = useCallback(
    (filePath: string) =>
      api.workspace.readFile({
        workspaceId: workspaceId ?? '',
        path: filePath,
        ...(activeWorktreeId ? { worktreeId: activeWorktreeId } : {}),
      }),
    [api, workspaceId, activeWorktreeId],
  );

  const executionRoot = activeWorktree?.worktreePath ?? rt.workspace?.root;
  const identity = rt.facts.state?.identity;
  const previewFiles = useSessionPreviewFiles(
    sessionKey,
    rt.activeExternal
      ? (sessionKey ?? '')
      : identity && identity.conversationId === rt.opened?.conversationId
        ? `${sessionKey}:${identity.branchId}`
        : '',
    rt.activeExternal?.snapshot.messages ?? rt.messages,
    executionRoot,
  );

  const activeTab = useMemo(
    () => wbState.tabs.find((t) => t.id === wbState.activeTabId),
    [wbState.activeTabId, wbState.tabs],
  );
  const activeKind = wbState.activeTabId === CONTEXT_TAB_ID ? 'context' : activeTab?.kind;
  const hasTerminalTab =
    wbState.open && (activeKind === 'terminal' || wbState.tabs.some((t) => t.kind === 'terminal'));
  const contextProps = useContextInspection(
    api,
    rt,
    wbState.open && activeKind === 'context',
    workspaceId,
    onOpenDelegationConversation,
  );

  // 切换会话时重置 Diff 局部范围游标。
  const [scopeOwner, setScopeOwner] = useState(sessionKey);
  if (scopeOwner !== sessionKey) {
    setScopeOwner(sessionKey);
    setDiffScope('session');
    setSelectedCpOrdinal(undefined);
    setCheckpoints([]);
    setDiffFiles([]);
    setDiffError('');
  }

  // 当工作台打开在「变更」标签（或会话累计 diffSummary 变化）时拉取真实检查点与 Diff 补丁。
  const diffTabPayloadOrdinal =
    typeof activeTab?.payload?.turnOrdinal === 'number' ? activeTab.payload.turnOrdinal : undefined;
  const diffFile = activeTab?.payload?.filePath;
  const diffTabWorktreeMerge = activeTab?.payload?.mode === 'worktree-merge';

  useEffect(() => {
    if (diffTabPayloadOrdinal !== undefined) {
      setDiffScope('checkpoint');
      setSelectedCpOrdinal(diffTabPayloadOrdinal);
    } else if (diffFile) {
      setDiffScope('session');
      setSelectedCpOrdinal(undefined);
    } else if (diffTabWorktreeMerge && activeWorktreeId) {
      setDiffScope('worktree_base');
    }
  }, [activeWorktreeId, diffFile, diffTabPayloadOrdinal, diffTabWorktreeMerge]);

  const diffSummaryKey = [
    rt.run?.phase ?? 'idle',
    rt.facts.state?.operation?.phase ?? 'idle',
    rt.facts.state?.diffSummary?.additions ?? 'x',
    rt.facts.state?.diffSummary?.deletions ?? 'x',
    rt.activeThread?.diffSummary?.additions ?? 0,
    rt.activeThread?.diffSummary?.deletions ?? 0,
    rt.activeExternal?.snapshot.session.status ?? '',
    diffRefreshTick,
  ].join(':');
  const externalSessionId = rt.activeExternal?.sessionId;
  const openedSessionId = rt.opened?.sessionId;
  const openedConversationId = rt.opened?.conversationId;
  // biome-ignore lint/correctness/useExhaustiveDependencies: diffSummaryKey 在检查点更新或还原后驱动重拉。
  useEffect(() => {
    if (!wbState.open || activeKind !== 'diff' || !workspaceId || !sessionKey) return;
    let cancelled = false;
    setDiffLoading(true);
    setDiffError('');

    const cpTarget = externalSessionId
      ? { workspaceId, externalSessionId }
      : openedSessionId && openedConversationId
        ? { workspaceId, sessionId: openedSessionId, conversationId: openedConversationId }
        : undefined;

    const load = async () => {
      if (diffScope === 'git') return;
      if (cpTarget) {
        const cpRes = await api.checkpoint.list(cpTarget).catch(() => ({ items: [] }));
        if (!cancelled) setCheckpoints(cpRes.items);
      }
      if (diffScope === 'worktree_base' && activeWorktree) {
        const wtDiff = await api.worktree.diff({ workspaceId, id: activeWorktree.id });
        if (!cancelled) setDiffFiles(wtDiff.files);
        return;
      }
      if (!cpTarget) {
        if (!cancelled) setDiffFiles([]);
        return;
      }
      const res = await api.checkpoint.diff({
        ...cpTarget,
        ...(diffScope === 'checkpoint' && selectedCpOrdinal !== undefined
          ? { ordinal: selectedCpOrdinal }
          : { includeLiveWorktree: true }),
      });
      if (!cancelled) setDiffFiles(res.files);
    };

    void load()
      .catch((err) => {
        if (!cancelled) setDiffError(failureMessage(err));
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    activeKind,
    activeWorktree,
    api,
    diffScope,
    diffSummaryKey,
    externalSessionId,
    openedConversationId,
    openedSessionId,
    selectedCpOrdinal,
    sessionKey,
    wbState.open,
    workspaceId,
  ]);

  // 当首次激活「终端」标签时懒拉起会话级保活 PTY 终端（仅订阅稳定 setter 与 shell 字符串，杜绝流式增量取消在途 ensure）。
  const currentTermSnap = sessionKey ? rt.terminalBySession[sessionKey] : undefined;
  const { preferredShell, setTerminalBySession } = rt;
  useEffect(() => {
    if (!hasTerminalTab || !workspaceId || !sessionKey || currentTermSnap) return;
    let cancelled = false;
    const shellPref = preferredShell !== 'auto' ? preferredShell : undefined;
    void api.terminal
      .ensure({
        workspaceId,
        sessionKey,
        ...(shellPref ? { shellId: shellPref } : {}),
      })
      .then((snap) => {
        if (cancelled) return;
        setTerminalBySession((prev) => ({ ...prev, [sessionKey]: snap }));
      })
      .catch((err) => {
        if (cancelled) return;
        setTerminalBySession((prev) => ({
          ...prev,
          [sessionKey]: {
            terminals: [],
            shells: [],
            unavailableReason: failureMessage(err),
          },
        }));
      });
    return () => {
      cancelled = true;
    };
  }, [
    api,
    currentTermSnap,
    hasTerminalTab,
    preferredShell,
    sessionKey,
    setTerminalBySession,
    workspaceId,
  ]);

  const allTools = useMemo<readonly ViewTool[]>(() => {
    const msgs = rt.activeExternal ? rt.activeExternal.snapshot.messages : rt.messages;
    return msgs.flatMap((m) => m.blocks.flatMap((b) => (b.tool ? [b.tool] : [])));
  }, [rt.activeExternal, rt.messages]);

  const insertFileMention = useCallback(
    (filePath: string, _formattedMention: string, lineRange?: FileLineSelection) => {
      const key = buildDraftScopeKey(sessionKey, workspaceId);
      const chip = buildFileReferenceChip({
        path: lineRange?.path ?? filePath,
        ...(lineRange ? { startLine: lineRange.startLine, endLine: lineRange.endLine } : {}),
      });
      useSessionStore.getState().addReferenceChip(key, chip);
    },
    [sessionKey, workspaceId],
  );

  if (!workspaceId || (!sessionKey && !rt.workspace?.trusted)) return undefined;
  const previewProps = {
    draftScope: buildDraftScopeKey(sessionKey, workspaceId),
    files: sessionKey ? previewFiles : [],
    workspaceRoot: executionRoot,
    onCreatePreviewUrl,
    onLoadPreviewFile,
    onReadFile,
    onOpenExternal,
    onReport: rt.setError,
  };
  const filesProps = {
    files: rt.fileList?.files ?? [],
    filesTruncated: rt.fileList?.truncated ?? false,
    onSearchFiles,
    onReadFile,
    onInsertFileReference: insertFileMention,
  };
  if (!sessionKey)
    return {
      sessionKey: buildDraftScopeKey(null, workspaceId),
      variant: 'launchpad',
      previewProps,
      filesProps,
    };
  const cpBaseParams = rt.activeExternal
    ? { workspaceId, externalSessionId: rt.activeExternal.sessionId }
    : rt.opened
      ? {
          workspaceId,
          sessionId: rt.opened.sessionId,
          conversationId: rt.opened.conversationId,
        }
      : { workspaceId };

  const selectedShell =
    selectedShellBySession[sessionKey] ??
    (rt.preferredShell !== 'auto' ? rt.preferredShell : currentTermSnap?.shells[0]?.id);

  const diffFocusLine =
    activeTab?.kind === 'diff' &&
    activeTab.payload?.focusLine &&
    typeof (activeTab.payload.focusLine as { line?: unknown }).line === 'number'
      ? (activeTab.payload.focusLine as { readonly side?: 'old' | 'new'; readonly line: number })
      : null;

  return {
    sessionKey,
    swarmProps:
      !rt.activeExternal &&
      Boolean(rt.workspace?.trusted) &&
      openedSessionId &&
      identity &&
      identity.conversationId === rt.opened?.conversationId
        ? {
            scopeKey: JSON.stringify([workspaceId, openedSessionId, identity.branchId]),
            onMember: (id: string) => onOpenDelegationConversation(id, workspaceId),
            approval: rt.facts.approvals.some((item) => item.sessionId === openedSessionId),
            request: async (action) => {
              const result = await api.run.swarm({
                workspaceId,
                sessionId: openedSessionId,
                branchId: identity.branchId,
                action,
              });
              if (action.kind !== 'get' && action.kind !== 'history') refreshSwarmDelivery();
              return result;
            },
          }
        : undefined,
    diffProps: {
      workspaceId,
      files: diffFiles,
      checkpoints,
      worktree: activeWorktree,
      isExternalSession: Boolean(rt.activeExternal),
      selectedScope: diffScope,
      selectedCheckpointOrdinal: selectedCpOrdinal,
      reviewFindings: reviewOptions?.reviewFindings,
      focusLine: diffFocusLine,
      onDispositionFinding: reviewOptions?.onDispositionFinding,
      loading: diffLoading,
      error: diffError || undefined,
      onScopeChange: (nextScope, ord) => {
        setDiffScope(nextScope);
        if (ord !== undefined) setSelectedCpOrdinal(ord);
      },
      onSelectCheckpoint: (ord) => {
        setDiffScope('checkpoint');
        setSelectedCpOrdinal(ord);
      },
      onRestoreCheckpoint: async (targetOrdinal, force) => {
        const res = await api.checkpoint.restore({
          ...cpBaseParams,
          targetOrdinal,
          ...(force ? { force: true } : {}),
        });
        setDiffRefreshTick((v) => v + 1);
        rt.reloadEvidence();
        rt.reloadCheckpoints();
        if (res.status === 'conflict') {
          return { status: 'conflict' as const, conflicts: res.conflicts };
        }
        if (res.status === 'noop') {
          return { status: 'error' as const, message: '当前检查点无需还原（无后续改动）' };
        }
        return {
          status: 'restored' as const,
          restoredCount: res.restoredFiles.length + res.deletedFiles.length,
        };
      },
      onPreviewMerge: (worktreeId) => api.worktree.previewMerge({ workspaceId, id: worktreeId }),
      onApplyMerge: async (params) => {
        const res = await api.worktree.applyMerge({
          workspaceId,
          id: params.worktreeId,
          previewToken: params.previewToken,
          ...(params.commitMessage ? { commitMessage: params.commitMessage } : {}),
        });
        setDiffRefreshTick((v) => v + 1);
        return res;
      },
      onResolveConflictWithAgent: (prompt) => {
        const key = buildDraftScopeKey(sessionKey, workspaceId);
        useSessionStore.getState().setDraft(key, prompt);
      },
    },
    previewProps,
    filesProps,
    terminalProps: buildWorkbenchTerminalProps({
      api,
      workspaceId,
      sessionKey,
      repoLabel: activeWorktree
        ? `${rt.workspace?.name ?? ''} (${activeWorktree.branch})`
        : rt.workspace?.name,
      currentTermSnap,
      selectedShell,
      terminalRestartGen,
      setSelectedShellBySession,
      setTerminalRestartGen,
      setTerminalBySession: rt.setTerminalBySession,
      setError: rt.setError,
    }),
    inspectorProps: {
      tools: allTools,
      workspaceRoot: rt.workspace?.root,
      executionRoot,
      conversationId: rt.opened?.conversationId ?? rt.activeExternal?.sessionId,
      evidence: rt.evidence,
      onReloadEvidence: rt.reloadEvidence,
      onOpenDelegationSession: (childSessionId) =>
        onOpenDelegationConversation(childSessionId, workspaceId),
      onOpenDiffFile: (filePath, callId) => {
        useShellStore.getState().openWorkbenchTab(sessionKey, {
          kind: 'diff',
          targetKey: filePath,
          payload: { filePath, callId },
        });
      },
    },
    contextProps,
  };
}
