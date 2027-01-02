import type { ViewExternalHarness } from '@kiturone/kapibala-host/view-model';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { useI18n } from '../../i18n.js';
import {
  type InboxItem,
  type SettingsTabId,
  type WorkspaceHierarchyNode,
  type WorkspaceHierarchyView,
  type WorkspaceHistoryPage,
  type WorkspaceSpace,
  buildDraftScopeKey,
  selectSessionWorkbench,
  useConfirmStore,
  useSessionStore,
  useShellStore,
} from '../../stores/index.js';
import { IconButton, SplitPane, type ToastItem, ToastViewport } from '../../ui/index.js';
import { toggleSessionWorkbenchPreservingTab } from '../thread/SessionHeader.js';
import { CommandPalette } from './CommandPalette.js';
import { NavigationRail } from './NavigationRail.js';
import { WorkspaceStageHost, flattenSplitSessions } from './WorkspaceStageHost.js';
import {
  type ShellViewportTier,
  type ShortcutDispatchContext,
  type ShortcutKeyEventLike,
  dispatchAppShellShortcut,
  isEditableElement,
  isInsideApprovalDeckElement,
  isTerminalElement,
  resolveViewportTier,
} from './shell-shortcuts.js';

export {
  dispatchAppShellShortcut,
  resolveViewportTier,
  type ShellViewportTier,
  type ShortcutDispatchContext,
  type ShortcutKeyEventLike,
};

/** `AppShell` 入参契约：工作区组合导航轨、主舞台与可选右侧工作台；设置由主舞台独占窗口宽度。 */
export interface AppShellProps {
  readonly platform?: 'darwin' | 'win32' | 'linux';
  readonly initialViewportWidth?: number;
  readonly inboxItems: readonly InboxItem[];
  readonly spaces: readonly WorkspaceSpace[];
  readonly hierarchies: Readonly<Record<string, WorkspaceHierarchyView>>;
  readonly historiesByWorkspace?: Readonly<Record<string, WorkspaceHistoryPage>>;
  readonly activeWorkspaceId?: string | null;
  readonly expandedWorkspaces?: Readonly<Record<string, boolean>>;
  readonly newDisabled?: boolean;
  readonly enabledHarnesses?: readonly Pick<ViewExternalHarness, 'id' | 'name' | 'transport'>[];
  readonly topBanner?: ReactNode;
  readonly toasts?: readonly ToastItem[];
  readonly onDismissToast?: (id: string) => void;
  readonly sessionStage: ReactNode;
  readonly launchpadStage: ReactNode;
  readonly workbenchStage?: ReactNode;
  readonly settingsStage?: ReactNode;
  readonly insightsStage?: ReactNode;
  readonly onOpenInsights: () => void;
  readonly automationsStage?: ReactNode;
  readonly onOpenAutomations?: () => void;
  readonly onNewConversation: () => void;
  readonly onRequestTrustActiveWorkspace?: () => void;
  readonly onCreateProject?: () => void;
  readonly onToggleWorkspace: (workspaceId: string) => void;
  readonly onSelectWorkspace: (space: WorkspaceSpace) => void;
  readonly onNewInWorkspace?: (space: WorkspaceSpace) => void;
  readonly onSelectInboxSession: (sessionKey: string, workspaceId: string) => void;
  readonly onSelectTreeSession: (node: WorkspaceHierarchyNode) => void;
  readonly onSearchSessions?: (query: string) => Promise<readonly WorkspaceHierarchyNode[]>;
  readonly onLaunchExternalHarness?: (harnessId: string) => void;
  readonly onRenameSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onTogglePinSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onArchiveSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onDeleteSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onPageChange?: (space: WorkspaceSpace, page: number) => void;
}

/**
 * Kapibala UI 2.0 顶层响应式应用壳（`AppShell`）。
 */
export function AppShell({
  platform = 'win32',
  initialViewportWidth = 1280,
  inboxItems,
  spaces,
  hierarchies,
  historiesByWorkspace,
  activeWorkspaceId,
  expandedWorkspaces,
  newDisabled = false,
  enabledHarnesses = [],
  topBanner,
  toasts = [],
  onDismissToast,
  sessionStage,
  launchpadStage,
  workbenchStage,
  settingsStage,
  insightsStage,
  onOpenInsights,
  automationsStage,
  onOpenAutomations,
  onNewConversation,
  onRequestTrustActiveWorkspace,
  onCreateProject,
  onToggleWorkspace,
  onSelectWorkspace,
  onNewInWorkspace,
  onSelectInboxSession,
  onSelectTreeSession,
  onSearchSessions,
  onLaunchExternalHarness,
  onRenameSession,
  onTogglePinSession,
  onArchiveSession,
  onDeleteSession,
  onPageChange,
}: AppShellProps) {
  const { t } = useI18n();
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : initialViewportWidth,
  );
  const tier = resolveViewportTier(viewportWidth);

  const activeSurface = useShellStore((s) => s.activeSurface);
  const railOpen = useShellStore((s) => s.railOpen);
  const narrowRailDrawerOpen = useShellStore((s) => s.narrowRailDrawerOpen);
  const commandPaletteOpen = useShellStore((s) => s.commandPaletteOpen);
  const workbenchBySession = useShellStore((s) => s.workbenchBySession);

  const activeSessionKey = useSessionStore((s) => s.activeSessionKey);
  const activeThread = useSessionStore((s) => s.activeThread);
  const replyApproval = useSessionStore((s) => s.replyApproval);

  const launchpadWorkbenchKey =
    !activeSessionKey && activeWorkspaceId && workbenchStage
      ? buildDraftScopeKey(null, activeWorkspaceId)
      : null;
  const workbenchKey = activeSessionKey ?? launchpadWorkbenchKey;
  const workbench = selectSessionWorkbench({ workbenchBySession }, workbenchKey);
  const toggleWorkbench = useCallback(
    (key: string) => {
      const shell = useShellStore.getState();
      const current = selectSessionWorkbench(shell, key);
      if (key === launchpadWorkbenchKey && current.tabs.length === 0) {
        shell.openWorkbenchTab(key, { kind: 'files' });
        return;
      }
      if (!current.open && key !== launchpadWorkbenchKey) {
        toggleSessionWorkbenchPreservingTab(key);
        return;
      }
      shell.toggleWorkbench(key);
    },
    [launchpadWorkbenchKey],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onResize = () => {
      const nextWidth = window.innerWidth;
      setViewportWidth(nextWidth);
      if (nextWidth >= 1024 && useShellStore.getState().narrowRailDrawerOpen) {
        useShellStore.getState().setNarrowRailDrawerOpen(false);
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const hasOpenNativeModalOrPopover =
        typeof document !== 'undefined' &&
        Boolean(
          document.querySelector(
            'dialog[open], [popover]:popover-open, [popover][data-open="true"]',
          ),
        );
      const hasPendingConfirm =
        event.key === 'Escape' &&
        activeSurface === 'workspace' &&
        useConfirmStore
          .getState()
          .pending.some((item) => !item.sessionKey || item.sessionKey === activeSessionKey);
      if (hasPendingConfirm && !hasOpenNativeModalOrPopover) {
        return;
      }
      dispatchAppShellShortcut(
        {
          key: event.key,
          code: event.code,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          defaultPrevented: event.defaultPrevented,
          isEditableTarget: isEditableElement(event.target),
          isTerminalTarget: isTerminalElement(event.target),
          isInsideApprovalDeck: isInsideApprovalDeckElement(event.target),
          hasOpenNativeModalOrPopover,
          preventDefault: () => event.preventDefault(),
        },
        {
          viewportWidth,
          activeSurface,
          activeSessionKey,
          workbenchKey,
          topApproval: activeThread?.approvals[0],
          onToggleCommandPalette: () => useShellStore.getState().toggleCommandPalette(),
          onToggleSettings: () => useShellStore.getState().toggleSettings(),
          onToggleRail: (w) => useShellStore.getState().toggleRail(w),
          onToggleWorkbench: toggleWorkbench,
          onNewConversation: () => {
            useShellStore.getState().returnToWorkspace();
            onNewConversation();
          },
          onActivateWorkbenchTab: (key, idx) =>
            useShellStore.getState().activateTabByIndex(key, idx),
          onApprovalShortcut: (approvalId, actionId) => void replyApproval(approvalId, actionId),
          onEscapeLayer: () =>
            useShellStore
              .getState()
              .closeTopmostLayerOnEscape({ sessionKey: workbenchKey, viewportWidth }),
        },
      );
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeSessionKey,
    activeSurface,
    activeThread,
    onNewConversation,
    replyApproval,
    toggleWorkbench,
    viewportWidth,
    workbenchKey,
  ]);

  const recentSessions = useMemo(
    () =>
      spaces
        .flatMap((sp) => flattenSplitSessions(hierarchies[sp.id]))
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt),
    [hierarchies, spaces],
  );

  const inlineCollapsed = tier === 'minimal' ? true : !railOpen;
  const isWorkspace = activeSurface === 'workspace';
  const isSettings = activeSurface === 'settings';
  const isInsights = activeSurface === 'insights';
  const isAutomations = activeSurface === 'automations';
  // 设置中心独占窗口宽度；工作区、洞察大盘与自动化主视图均保留左侧导航轨。
  const showRail = !isSettings;
  const rightOpen =
    isWorkspace && Boolean(workbenchKey) && workbench.open && Boolean(workbenchStage);

  const leftStage = isSettings
    ? (settingsStage ?? launchpadStage)
    : isInsights
      ? (insightsStage ?? launchpadStage)
      : isAutomations
        ? (automationsStage ?? launchpadStage)
        : activeSessionKey
          ? sessionStage
          : launchpadStage;

  const openSettingsTab = (tab?: SettingsTabId) => useShellStore.getState().openSettings(tab);
  const closeDrawer = () => useShellStore.getState().setNarrowRailDrawerOpen(false);
  const activeSpace = activeWorkspaceId
    ? spaces.find((s) => s.id === activeWorkspaceId)
    : undefined;
  const baseRailProps = {
    platform,
    newDisabled,
    activeWorkspaceName: activeSpace?.name,
    activeWorkspaceTrusted: activeSpace?.trusted,
    onRequestTrustActiveWorkspace,
    inboxItems,
    automationsActive: isAutomations,
    onOpenAutomations: onOpenAutomations
      ? () => {
          closeDrawer();
          if (activeSurface === 'automations') useShellStore.getState().returnToWorkspace();
          else onOpenAutomations();
        }
      : undefined,
    spaces,
    hierarchies,
    historiesByWorkspace,
    activeWorkspaceId,
    activeSessionKey,
    expandedWorkspaces,
    onCreateProject,
    onToggleWorkspace,
    onSelectWorkspace,
    onNewInWorkspace: onNewInWorkspace
      ? (space: WorkspaceSpace) => {
          useShellStore.getState().returnToWorkspace();
          onNewInWorkspace(space);
        }
      : undefined,
    insightsActive: activeSurface === 'insights',
    onOpenInsights: () => {
      closeDrawer();
      if (activeSurface === 'insights') useShellStore.getState().returnToWorkspace();
      else onOpenInsights();
    },
    onRenameSession,
    onTogglePinSession,
    onArchiveSession,
    onDeleteSession,
    onPageChange,
  } as const;

  const drawerOpen = showRail && tier === 'minimal' && narrowRailDrawerOpen;
  const openWorkspaceAnd = (fn: () => void) => {
    if (drawerOpen) closeDrawer();
    useShellStore.getState().returnToWorkspace();
    fn();
  };
  const sharedRailHandlers = {
    onNewConversation: () => openWorkspaceAnd(onNewConversation),
    onOpenCommandPalette: () => {
      if (drawerOpen) closeDrawer();
      useShellStore.getState().setCommandPaletteOpen(true);
    },
    onOpenSettings: () => {
      if (drawerOpen) closeDrawer();
      openSettingsTab();
    },
    onSelectInboxSession: (key: string, wsId: string) =>
      openWorkspaceAnd(() => onSelectInboxSession(key, wsId)),
    onSelectTreeSession: (node: Parameters<typeof onSelectTreeSession>[0]) =>
      openWorkspaceAnd(() => onSelectTreeSession(node)),
  };

  return (
    <div data-viewport={tier} className="kpbl-app-shell">
      {showRail ? (
        <NavigationRail
          {...baseRailProps}
          {...sharedRailHandlers}
          collapsed={inlineCollapsed}
          onToggleRail={() => useShellStore.getState().toggleRail(viewportWidth)}
        />
      ) : null}

      {drawerOpen ? (
        <>
          <button
            type="button"
            aria-label={t('rail.closeDrawerAria')}
            className="kpbl-drawer-scrim"
            onClick={closeDrawer}
          />
          <NavigationRail
            {...baseRailProps}
            {...sharedRailHandlers}
            drawerMode={true}
            onToggleRail={closeDrawer}
          />
        </>
      ) : null}

      <main className="kpbl-shell-main" inert={drawerOpen || undefined}>
        {!isWorkspace && platform !== 'linux' ? (
          <div className="kpbl-settings-titlebar kpbl-drag" aria-hidden="true" />
        ) : null}
        {isWorkspace ? topBanner : null}
        <SplitPane
          className={launchpadWorkbenchKey && isWorkspace ? 'kpbl-launchpad-split' : undefined}
          rightOpen={rightOpen}
          ratio={workbench.widthRatio}
          onRatioChange={(ratio) => {
            if (workbenchKey) {
              useShellStore.getState().setWorkbenchWidthRatio(workbenchKey, ratio, viewportWidth);
            }
          }}
          left={
            isWorkspace && launchpadWorkbenchKey ? (
              <>
                <IconButton
                  icon="split-horizontal"
                  active={rightOpen}
                  aria-label={t('header.toggleWorkbenchAria')}
                  aria-expanded={rightOpen}
                  title=""
                  data-tooltip={`${t('header.toggleWorkbenchAria')}（${platform === 'darwin' ? '⌘J' : 'Ctrl+J'}）`}
                  data-tip-side="bottom"
                  data-tip-align="end"
                  className="kpbl-launchpad-workbench-toggle kpbl-no-drag kpbl-tip"
                  onClick={() => toggleWorkbench(launchpadWorkbenchKey)}
                />
                {leftStage}
              </>
            ) : (
              <WorkspaceStageHost
                activeSessionKey={activeSessionKey}
                isWorkspace={isWorkspace}
                primary={leftStage}
                sessions={recentSessions}
                onSelectTreeSession={onSelectTreeSession}
              />
            )
          }
          right={rightOpen ? (workbenchStage ?? null) : null}
        />
      </main>

      <CommandPalette
        open={commandPaletteOpen}
        onOpenChange={(open) => useShellStore.getState().setCommandPaletteOpen(open)}
        platform={platform}
        recentSessions={recentSessions}
        enabledHarnesses={enabledHarnesses}
        canToggleWorkbench={Boolean(workbenchKey && isWorkspace)}
        onSearchSessions={onSearchSessions}
        onSelectSession={(node) => {
          useShellStore.getState().returnToWorkspace();
          onSelectTreeSession(node);
        }}
        onLaunchExternalHarness={onLaunchExternalHarness}
        onNewConversation={() => {
          useShellStore.getState().returnToWorkspace();
          onNewConversation();
        }}
        onOpenInbox={() => useShellStore.getState().openInboxView(viewportWidth)}
        onOpenAutomations={onOpenAutomations}
        onOpenInsights={onOpenInsights}
        onToggleRail={
          showRail ? () => useShellStore.getState().toggleRail(viewportWidth) : undefined
        }
        onToggleWorkbench={() => {
          if (workbenchKey) toggleWorkbench(workbenchKey);
        }}
        onOpenSettingsTab={(tab) => openSettingsTab(tab)}
      />

      <ToastViewport toasts={toasts} onDismiss={(id) => onDismissToast?.(id)} />
    </div>
  );
}
