import { useMemo, useState } from 'react';
import type { DesktopAPI } from '../shared/contracts.js';
import * as Dialogs from './app/DesktopDialogs.js';
import { useAppToastBindings } from './app/app-toasts.js';
import {
  HostRecoveryBanner,
  classifyErrorBannerKind,
  failureMessage,
} from './app/desktop-helpers.js';
import { useCollaborationRuns } from './app/useCollaborationRuns.js';
import { useDesktopRuntime } from './app/useDesktopRuntime.js';
import { useSessionActions } from './app/useSessionActions.js';
import { useSessionCallbacks } from './app/useSessionCallbacks.js';
import { useWorkbenchController } from './app/useWorkbenchController.js';
import { useI18n } from './i18n.js';
import { formatStagedTurnHint } from './mode-labels.js';
import { EmbeddedRemoteShell } from './remote/EmbeddedRemoteShell.js';
import {
  buildDraftScopeKey,
  selectInboxItems,
  selectWorkspaceHierarchy,
  useSessionStore,
  useShellStore,
  useWorkspaceStore,
} from './stores/index.js';
import { type ActiveWatchSummaryItem, ComposerDock } from './surfaces/composer/index.js';
import { LaunchpadView } from './surfaces/launchpad/index.js';
import { AppShell } from './surfaces/shell/index.js';
import { CollaborationReviewStack, SessionStage } from './surfaces/thread/index.js';
import { WorkbenchStage } from './surfaces/workbench/index.js';
const api: DesktopAPI = window.kapibala;

function detectPlatform(): 'darwin' | 'win32' | 'linux' {
  const p = typeof document !== 'undefined' ? document.documentElement.dataset.platform : undefined;
  return p === 'darwin' || p === 'win32' || p === 'linux' ? p : 'win32';
}

/**
 * Kapibala UI 2.0 桌面应用根组件：
 * 组合 `AppShell`、`LaunchpadView`、`SessionStage`、`ComposerDock`、`WorkbenchStage`、`SettingsStage` 与受控模态框集合；
 * 运行与权限裁决唯一真源始终驻留 `agent-host`。
 */
export function App() {
  const { locale, t } = useI18n();
  const [platform] = useState(detectPlatform);
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  const rt = useDesktopRuntime(api);
  const actions = useSessionActions(api, rt);
  const {
    handleContinue,
    handleJumpToChildSession,
    handleRegenerate,
    handleRestoreAndRetry,
    handleRestoreCheckpoint,
    handleEditUserMessage,
  } = useSessionCallbacks(rt, actions, t);
  const collab = useCollaborationRuns(api, rt);
  const workbenchProps = useWorkbenchController(api, rt, handleJumpToChildSession, {
    reviewFindings: collab.diffReviewFindings,
    onDispositionFinding: collab.handleDiffDispositionFinding,
  });

  const wsSpaces = useWorkspaceStore((s) => s.spaces);
  const wsHistories = useWorkspaceStore((s) => s.historiesByWorkspace);
  const wsExternal = useWorkspaceStore((s) => s.externalByWorkspace);
  const wsLive = useWorkspaceStore((s) => s.liveStatuses);
  const expandedWorkspaces = useWorkspaceStore((s) => s.expandedWorkspaces);

  const worktreeEnabled = useSessionStore((s) => s.worktreeEnabled);
  const worktreeBranchDraft = useSessionStore((s) => s.worktreeBranchDraft);
  const launchpadScope = buildDraftScopeKey(null, rt.workspace?.id ?? null);
  const launchpadDraft = useSessionStore((s) => s.draftsByKey[launchpadScope] ?? '');

  const inboxItems = useMemo(
    () =>
      selectInboxItems({
        spaces: wsSpaces,
        liveStatuses: wsLive,
        externalByWorkspace: wsExternal,
      }),
    [wsExternal, wsLive, wsSpaces],
  );
  const hierarchies = useMemo(() => {
    const record: Record<string, ReturnType<typeof selectWorkspaceHierarchy>> = {};
    for (const sp of wsSpaces) {
      record[sp.id] = selectWorkspaceHierarchy(
        {
          historiesByWorkspace: wsHistories,
          externalByWorkspace: wsExternal,
          liveStatuses: wsLive,
        },
        sp.id,
      );
    }
    return record;
  }, [wsExternal, wsHistories, wsLive, wsSpaces]);

  const trustedWorkspaceId = rt.workspace?.trusted ? rt.workspace.id : undefined;
  const availableHarnesses =
    rt.harnessCatalog && rt.harnessCatalog.workspaceId === trustedWorkspaceId
      ? rt.harnessCatalog.choices
      : [];

  const stagedHintText = useMemo(
    () =>
      formatStagedTurnHint({
        locale,
        activeExternalHarnessId: rt.activeExternal?.snapshot.session.harnessId,
        activeExtStaged: actions.activeExtStaged,
        hasOpenedNative: Boolean(rt.opened),
        currentNativeRole: rt.opened?.configuration.role,
        activeStagedToExtName: actions.activeStagedToExt?.name,
        activeStagedLocalRole: actions.activeStagedLocal
          ? (actions.activeStagedLocal.role ?? rt.opened?.configuration.role ?? 'default')
          : undefined,
        composerModelName: actions.composerModel?.name,
      }),
    [
      actions.activeExtStaged,
      actions.activeStagedLocal,
      actions.activeStagedToExt,
      actions.composerModel?.name,
      locale,
      rt.activeExternal,
      rt.opened,
    ],
  );

  const activeNotices = rt.activeExternal
    ? rt.activeExternal.snapshot.notices
    : (rt.facts.state?.notices ?? []);

  const { toasts, onDismissToast } = useAppToastBindings(
    rt as never,
    actions as never,
    activeNotices,
    {
      archiveTitleOf: (title) => t('rail.archivedToastTitle', { title }),
      undo: t('rail.undoArchive'),
      view: t('toast.view'),
    },
  );

  const archiveCurrentSession = rt.opened
    ? () =>
        actions.archiveNode(
          rt.opened!.workspaceId,
          rt.opened!.conversationId,
          rt.activeThread?.title,
          'native',
        )
    : rt.activeExternal
      ? () =>
          actions.archiveNode(
            rt.activeExternal!.workspaceId,
            rt.activeExternal!.sessionId,
            rt.activeThread?.title,
            'external',
          )
      : undefined;

  const isReadonlyExternalArchive = Boolean(
    rt.activeExternal && rt.activeThread && !rt.activeThread.capabilities.canContinue,
  );

  const composerDock = (
    <ComposerDock
      thread={rt.activeThread}
      approvalProps={{
        onInspectApproval: (approval) => {
          if (!rt.activeThread) return;
          useShellStore.getState().openWorkbenchTab(rt.activeThread.sessionKey, {
            kind: 'inspector',
            targetKey: `approval:${approval.id}`,
            payload: { approval },
          });
        },
        onJumpToChildSession: (childSessionId) => {
          if (rt.workspace) {
            void rt.act(() => actions.openConversation(childSessionId, rt.workspace));
          }
        },
      }}
      statusStripProps={{
        gitBranch: rt.facts.inspection?.status?.gitBranch,
        contextUsage: rt.facts.inspection?.status?.contextUsage,
        statusFacts: rt.facts.inspection?.status,
        watches: (
          rt.facts.inspection as
            | { readonly watches?: readonly ActiveWatchSummaryItem[] }
            | undefined
        )?.watches,
        onStopRetry: () => void actions.cancelActiveRun(),
        onCancelWatch: rt.opened
          ? (watchId) => {
              void api.run
                .command({
                  workspaceId: rt.opened!.workspaceId,
                  sessionId: rt.opened!.sessionId,
                  input: `/watches cancel ${watchId}`,
                })
                .catch((e) => rt.setError(failureMessage(e)));
            }
          : undefined,
        onOpenPortPreview: (url) => {
          if (!rt.activeThread) return;
          useShellStore.getState().openWorkbenchTab(rt.activeThread.sessionKey, {
            kind: 'preview',
            targetKey: url,
            payload: { url },
          });
        },
      }}
      composerProps={{
        steerRunId:
          rt.opened && !rt.activeExternal ? rt.facts.runs[rt.opened.sessionId]?.runId : undefined,
        sessionKey: rt.activeThread?.sessionKey ?? null,
        workspaceId: rt.workspace?.id ?? null,
        worktreeId: rt.activeWorktreeId ?? null,
        spaces: wsSpaces,
        busy: rt.busy || isReadonlyExternalArchive,
        hideMissingKeyGuidance: !rt.activeThread,
        placeholder: isReadonlyExternalArchive
          ? t('composer.readonlyArchivePlaceholder')
          : undefined,
        readonlyArchiveActionLabel:
          isReadonlyExternalArchive && rt.activeExternal
            ? t('composer.newExternalSessionBtn', {
                name: rt.activeExternal.snapshot.session.harnessName,
              })
            : undefined,
        onReadonlyArchiveAction:
          isReadonlyExternalArchive && rt.activeExternal
            ? () => {
                const { harnessId, harnessName } = rt.activeExternal!.snapshot.session;
                void rt.act(() =>
                  actions.showNewConversation(rt.workspace, { id: harnessId, name: harnessName }),
                );
              }
            : undefined,
        models: actions.usableModels,
        providers: rt.catalog?.providers ?? [],
        harnesses: availableHarnesses,
        selectedModel: actions.composerModel,
        selectedHarness: actions.composerHarness,
        queryQuota: api.external.quota,
        role: rt.opened ? actions.effectiveRole : undefined,
        refreshingHarnessId: rt.refreshingHarnessId,
        permissionMode: actions.composerMode,
        worktreeEnabled,
        worktreeBranchDraft,
        ...rt.workspaceBranches,
        onCheckoutBranch: rt.checkoutBranch,
        commandFeedbacks: actions.commandFeedbacks,
        stagedHintText,
        onCancelStaged: actions.cancelStagedSelection,
        commands: rt.commandList?.commands ?? [],
        skills: rt.skillList?.skills ?? [],
        skillsInstalled: rt.skillList?.installed,
        files: rt.fileList?.files ?? [],
        filesTruncated: rt.fileList?.truncated,
        onLoadReferenceCandidates: collab.loadReferenceCandidates,
        onSearchReferences: collab.searchReferences,
        onOpenReferenceFile: collab.openReferenceFile,
        onOpenReferenceSession: (chip) => {
          const sid = chip.target.split('#')[0];
          if (sid && rt.workspace) void rt.act(() => actions.openConversation(sid, rt.workspace));
        },
        queueAutoFlushBlocked: rt.facts.error ? true : undefined,
        onSend: actions.handleSend,
        onCancel: actions.cancelActiveRun,
        onDismissFeedback: actions.dismissFeedback,
        onSelectModel: actions.chooseModel,
        onSelectRole: rt.opened ? actions.chooseRole : undefined,
        onSelectHarness: actions.chooseHarness,
        onRefreshHarnessModels: (id, opts) => void rt.refreshHarnessModels(id, opts),
        onOpenModelSettings: () => useShellStore.getState().openSettings('providers'),
        onOpenExternalSettings: () => useShellStore.getState().openSettings('external'),
        onSelectWorkspace: (sp) => {
          const target = rt.spaces.find((s) => s.id === sp.id);
          if (target) void rt.act(() => rt.selectSpace(target));
        },
        onCreateProject: () => setProjectDialogOpen(true),
        onSelectPermissionMode: actions.choosePermissionMode,
        onRequestTrustWorkspace: () => {
          if (rt.workspace && !rt.workspace.trusted) rt.setTrustTarget(rt.workspace);
        },
      }}
    />
  );

  const currentPinned = Boolean(
    rt.opened &&
      rt.workspace &&
      rt.histories[rt.workspace.id]?.items.find(
        (i) => i.conversationId === rt.opened?.conversationId,
      )?.pinned,
  );
  const activeHostId = useShellStore((s) => s.activeHostId);
  const activeSurface = useShellStore((s) => s.activeSurface);
  const errorBannerText = rt.error || rt.facts.error;

  if (activeHostId && activeSurface === 'workspace') {
    return <EmbeddedRemoteShell hostId={activeHostId} platform={platform} />;
  }

  return (
    <>
      <AppShell
        platform={platform}
        inboxItems={inboxItems}
        spaces={wsSpaces}
        hierarchies={hierarchies}
        historiesByWorkspace={wsHistories}
        activeWorkspaceId={rt.workspace?.id ?? null}
        onRequestTrustActiveWorkspace={() => {
          if (rt.workspace && !rt.workspace.trusted) rt.setTrustTarget(rt.workspace);
        }}
        expandedWorkspaces={expandedWorkspaces}
        newDisabled={rt.busy || !rt.workspace?.trusted}
        enabledHarnesses={availableHarnesses}
        topBanner={
          errorBannerText ? (
            <HostRecoveryBanner
              message={errorBannerText}
              kind={classifyErrorBannerKind(errorBannerText, Boolean(rt.facts.error))}
              hasOpenSession={Boolean(rt.opened)}
              onDismiss={rt.facts.error ? undefined : () => rt.setError('')}
              onRefreshRun={() => {
                if (rt.opened) void rt.act(() => rt.client.refreshRun(rt.opened!));
              }}
              onResync={() => void rt.act(() => rt.client.resync())}
              onOpenSettings={() => useShellStore.getState().openSettings('providers')}
              onReconnect={() =>
                void api.app.reconnect().catch((e) => rt.setError(failureMessage(e)))
              }
            />
          ) : null
        }
        toasts={toasts}
        onDismissToast={onDismissToast}
        launchpadStage={
          <LaunchpadView
            spaces={wsSpaces}
            activeWorkspaceId={rt.workspace?.id ?? null}
            draft={launchpadDraft}
            missingApiKey={!actions.composerHarness && actions.usableModels.length === 0}
            onOpenModelSettings={() => useShellStore.getState().openSettings('providers')}
            onOpenExistingProject={() => setProjectDialogOpen(true)}
            onOpenExternalHarnesses={() => useShellStore.getState().openSettings('external')}
            composerSlot={composerDock}
          />
        }
        sessionStage={
          rt.activeThread ? (
            <SessionStage
              thread={rt.activeThread}
              workspaceRoot={rt.activeThread.worktree?.worktreePath ?? rt.workspace?.root}
              platform={platform}
              pinned={currentPinned}
              composerSlot={composerDock}
              collaborationSlot={<CollaborationReviewStack {...collab.stackProps} />}
              onToggleRail={() =>
                useShellStore
                  .getState()
                  .toggleRail(typeof window !== 'undefined' ? window.innerWidth : 1280)
              }
              onRenameTitle={actions.renameActiveSession}
              onTogglePin={
                rt.opened
                  ? () =>
                      actions.togglePinNode(
                        rt.opened!.workspaceId,
                        rt.opened!.conversationId,
                        currentPinned,
                      )
                  : undefined
              }
              onForkSession={rt.opened ? actions.forkSession : undefined}
              onBranchWithSummary={rt.opened ? actions.branchWithSummary : undefined}
              onArchiveSession={archiveCurrentSession}
              onCloseExternalProcess={
                rt.activeExternal ? actions.closeActiveExternalProcess : undefined
              }
              onCloseSession={() => void actions.closeCurrentSession()}
              onJumpToChildSession={handleJumpToChildSession}
              onRegenerate={handleRegenerate}
              onRestoreAndRetry={handleRestoreAndRetry}
              onRestoreCheckpoint={handleRestoreCheckpoint}
              onEditUserMessage={handleEditUserMessage}
              onContinue={rt.opened ? handleContinue : undefined}
              onReport={rt.setError}
            />
          ) : null
        }
        workbenchStage={workbenchProps ? <WorkbenchStage {...workbenchProps} /> : undefined}
        settingsStage={<Dialogs.ConnectedSettingsStage api={api} rt={rt} actions={actions} />}
        insightsStage={<Dialogs.ConnectedInsightsStage rt={rt} />}
        onOpenInsights={() => useShellStore.getState().openInsights()}
        automationsStage={<Dialogs.ConnectedAutomationsStage rt={rt} actions={actions} />}
        onOpenAutomations={() => useShellStore.getState().openAutomations()}
        onNewConversation={() => void rt.act(() => actions.showNewConversation(rt.workspace))}
        onCreateProject={() => setProjectDialogOpen(true)}
        onToggleWorkspace={(wsId) => useWorkspaceStore.getState().toggleWorkspaceExpanded(wsId)}
        onSelectWorkspace={(sp) => {
          const target = rt.spaces.find((s) => s.id === sp.id);
          if (target) void rt.act(() => rt.selectSpace(target));
        }}
        onNewInWorkspace={(sp) => {
          const target = rt.spaces.find((s) => s.id === sp.id);
          if (target) void rt.act(() => actions.showNewConversation(target));
        }}
        onSelectInboxSession={actions.handleInboxSelect}
        onSelectTreeSession={actions.handleTreeNodeSelect}
        onSearchSessions={rt.searchSessionsAcrossSpaces}
        onLaunchExternalHarness={(id) => {
          const h = availableHarnesses.find((x) => x.id === id);
          if (h)
            void rt.act(() =>
              actions.showNewConversation(rt.workspace, { id: h.id, name: h.name }),
            );
        }}
        onRenameSession={(node) =>
          actions.setPendingRename({
            workspaceId: node.workspaceId,
            conversationId: node.id,
            title: node.title,
            kind: node.kind,
          })
        }
        onTogglePinSession={(n) => actions.togglePinNode(n.workspaceId, n.id, n.pinned)}
        onArchiveSession={(n) => actions.archiveNode(n.workspaceId, n.id, n.title, n.kind)}
        onDeleteSession={actions.requestDeleteNode}
        onPageChange={(sp, page) => {
          const target = rt.spaces.find((s) => s.id === sp.id);
          if (target) void rt.act(() => rt.refreshHistory(target, page));
        }}
      />

      <Dialogs.DesktopModalHost
        api={api}
        rt={rt}
        actions={actions}
        projectDialogOpen={projectDialogOpen}
        onProjectDialogOpenChange={setProjectDialogOpen}
      />
    </>
  );
}
