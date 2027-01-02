import type { GtdLedgerEntry } from '@kiturone/kapibala-client';
import { useI18n } from '../../i18n.js';
import {
  type InboxItem,
  type WorkspaceHierarchyNode,
  type WorkspaceHierarchyView,
  type WorkspaceHistoryPage,
  type WorkspaceSpace,
  useShellStore,
} from '../../stores/index.js';
import { BrandMark, Button, IconButton, Segmented, StatusDot } from '../../ui/index.js';
import { type GtdSidebarItem, GtdSidebarView } from './GtdSidebarView.js';
import { HostMenu } from './HostMenu.js';
import { InboxSection } from './InboxSection.js';
import { WorkspaceTree } from './WorkspaceTree.js';
import { useLiveGtdSidebar } from './useLiveGtdSidebar.js';

/**
 * `NavigationRail` 入参契约（017 §6.1 & §7）：
 * 默认中文态严格保留桌面 E2E 导航锚点名称，英文态经 `useI18n()` 实时对齐。
 */
export interface NavigationRailProps {
  readonly collapsed?: boolean;
  readonly drawerMode?: boolean;
  readonly platform?: 'darwin' | 'win32' | 'linux';
  readonly newDisabled?: boolean;
  readonly inboxItems: readonly InboxItem[];
  readonly spaces: readonly WorkspaceSpace[];
  readonly hierarchies: Readonly<Record<string, WorkspaceHierarchyView>>;
  readonly historiesByWorkspace?: Readonly<Record<string, WorkspaceHistoryPage>>;
  readonly activeWorkspaceId?: string | null;
  /** 当前激活工作区名称，用于左侧 `+` 按钮提示明确展示目标项目。 */
  readonly activeWorkspaceName?: string;
  /** 当前激活工作区是否已获目录信任；未信任且提供信任回调时允许点击 `+` 触发授权。 */
  readonly activeWorkspaceTrusted?: boolean;
  /** 当前激活工作区未信任时点击 `+` 触发的信任确认回调。 */
  readonly onRequestTrustActiveWorkspace?: () => void;
  readonly activeSessionKey?: string | null;
  readonly expandedWorkspaces?: Readonly<Record<string, boolean>>;
  readonly onNewConversation: () => void;
  readonly onToggleRail: () => void;
  readonly onOpenCommandPalette: () => void;
  readonly onOpenSettings: () => void;
  /** 打开一级洞察大盘；与设置中心同级互斥，左栏保持可见。 */
  readonly onOpenInsights: () => void;
  /** 洞察大盘当前是否处于活动态，用于底栏图标高亮反馈。 */
  readonly insightsActive?: boolean;
  /** 打开一级自动化与定时任务主视图（可选，保持旧单测向后兼容）。 */
  readonly onOpenAutomations?: () => void;
  /** 自动化主视图是否处于活动态。 */
  readonly automationsActive?: boolean;
  readonly onCreateProject?: () => void;
  readonly onToggleWorkspace: (workspaceId: string) => void;
  readonly onSelectWorkspace: (space: WorkspaceSpace) => void;
  readonly onNewInWorkspace?: (space: WorkspaceSpace) => void;
  readonly onSelectInboxSession: (sessionKey: string, workspaceId: string) => void;
  readonly onSelectTreeSession: (node: WorkspaceHierarchyNode) => void;
  readonly onRenameSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onTogglePinSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onArchiveSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onDeleteSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onPageChange?: (space: WorkspaceSpace, page: number) => void;
  /** 可选 GTD 收件箱分诊数据源；提供时左栏展示「项目树 / 收件箱」模式切换。 */
  readonly gtdItems?: readonly GtdSidebarItem[];
  readonly gtdLedger?: Readonly<Record<string, GtdLedgerEntry>>;
  readonly onSelectGtdSession?: (sessionId: string) => void;
  readonly onPatchGtdLedger?: (
    sessionId: string,
    patch: { readonly settledAt?: number | null; readonly snoozeUntil?: number | null },
  ) => Promise<boolean>;
  readonly onOpenSplitSession?: (sessionId: string) => void;
}

/**
 * 左栏空间与会话导航轨（`NavigationRail`）。
 */
export function NavigationRail({
  collapsed = false,
  drawerMode = false,
  platform = 'win32',
  newDisabled = false,
  inboxItems,
  spaces,
  hierarchies,
  historiesByWorkspace,
  activeWorkspaceId,
  activeWorkspaceName,
  activeWorkspaceTrusted,
  onRequestTrustActiveWorkspace,
  activeSessionKey,
  expandedWorkspaces,
  onNewConversation,
  onToggleRail,
  onOpenCommandPalette,
  onOpenSettings,
  onOpenInsights,
  insightsActive = false,
  onOpenAutomations,
  automationsActive = false,
  onCreateProject,
  onToggleWorkspace,
  onSelectWorkspace,
  onNewInWorkspace,
  onSelectInboxSession,
  onSelectTreeSession,
  onRenameSession,
  onTogglePinSession,
  onArchiveSession,
  onDeleteSession,
  onPageChange,
  gtdItems,
  gtdLedger,
  onSelectGtdSession,
  onPatchGtdLedger,
  onOpenSplitSession,
}: NavigationRailProps) {
  const { locale, t } = useI18n();
  const isCollapsed = collapsed && !drawerMode;
  const railViewMode = useShellStore((s) => s.railViewMode);
  const setRailViewMode = useShellStore((s) => s.setRailViewMode);
  const liveGtd = useLiveGtdSidebar({
    hierarchies,
    inboxItems,
    active: !isCollapsed && railViewMode === 'gtd',
  });
  const resolvedGtdItems = gtdItems ?? liveGtd.items;
  const resolvedGtdLedger = gtdLedger ?? liveGtd.ledger;
  const handleSelectGtdSession = (sessionId: string) => {
    if (onSelectGtdSession) {
      onSelectGtdSession(sessionId);
      return;
    }
    const node = liveGtd.nodeBySessionKey.get(sessionId);
    if (node) {
      liveGtd.patchLedger(sessionId, { viewedAt: Date.now() });
      onSelectTreeSession(node);
    }
  };
  const handlePatchGtdLedger = onPatchGtdLedger ?? liveGtd.patchLedger;
  const isMac = platform === 'darwin';
  const modSymbol = isMac ? '⌘' : 'Ctrl+';
  const hasWaitingApproval = inboxItems.some((item) => item.status === 'waiting_approval');
  const hasRunning = inboxItems.some((item) => item.status === 'running');
  const activeSpace = activeWorkspaceId
    ? spaces.find((space) => space.id === activeWorkspaceId)
    : undefined;
  const resolvedWorkspaceName = activeWorkspaceName ?? activeSpace?.name;
  const resolvedWorkspaceTrusted = activeWorkspaceTrusted ?? activeSpace?.trusted ?? true;
  const shouldPromptTrustOnNew =
    !resolvedWorkspaceTrusted && Boolean(onRequestTrustActiveWorkspace);
  const newChatDisabled = shouldPromptTrustOnNew ? false : newDisabled;
  const newChatTooltip = shouldPromptTrustOnNew
    ? resolvedWorkspaceName
      ? t('rail.newChatUntrustedTooltip', { name: resolvedWorkspaceName })
      : t('rail.newChatUntrustedFallbackTooltip')
    : resolvedWorkspaceName
      ? t('rail.newInWorkspaceAria', { name: resolvedWorkspaceName })
      : t('rail.newChat');
  const handleNewChatClick = () => {
    if (shouldPromptTrustOnNew) {
      onRequestTrustActiveWorkspace?.();
      return;
    }
    onNewConversation();
  };

  /**
   * 展开、收起和抽屉共用底栏，主机入口紧邻设置，键盘和鼠标均可读取按钮提示。
   */
  const railTools = (
    <>
      <IconButton
        size="sm"
        icon="pulse"
        active={insightsActive}
        aria-label={t('rail.insightsAria')}
        title=""
        data-tooltip={t('rail.insightsLabel')}
        data-tip-side="top"
        className="kpbl-tip"
        onClick={onOpenInsights}
      />
      <HostMenu />
      <IconButton
        size="sm"
        icon="gear"
        aria-label={t('rail.openSettingsAria')}
        title=""
        data-tooltip={t('rail.settingsLabel')}
        data-tip-side="top"
        className="kpbl-tip"
        onClick={onOpenSettings}
      />
    </>
  );

  if (isCollapsed) {
    return (
      <aside aria-label={t('rail.landmark')} data-collapsed="true" className="kpbl-nav-rail">
        <div data-macos-inset={isMac ? 'true' : undefined} className="kpbl-rail-topbar kpbl-drag">
          <IconButton
            size="sm"
            icon="sidebar"
            aria-label={t('rail.toggle')}
            active={false}
            title=""
            data-tooltip={t('rail.toggle')}
            data-tip-side="bottom"
            className="kpbl-tip"
            onClick={onToggleRail}
          />
        </div>
        <div className="kpbl-rail-collapsed-stack">
          <IconButton
            size="sm"
            icon="plus"
            aria-label={t('rail.newChat')}
            disabled={newChatDisabled}
            title=""
            data-tooltip={newChatTooltip}
            data-tip-side="bottom"
            className="kpbl-tip"
            onClick={handleNewChatClick}
          />
          <IconButton
            size="sm"
            icon="magnifying-glass"
            aria-label={t('rail.searchAria')}
            title=""
            data-tooltip={`${t('rail.searchAria')}（${modSymbol}K）`}
            data-tip-side="bottom"
            className="kpbl-tip"
            onClick={onOpenCommandPalette}
          />
          {onOpenAutomations ? (
            <IconButton
              size="sm"
              icon="alarm"
              active={automationsActive}
              aria-pressed={automationsActive}
              aria-label={t('rail.automationsAria')}
              title=""
              data-tooltip={t('rail.automationsLabel')}
              data-tip-side="bottom"
              className="kpbl-tip"
              onClick={onOpenAutomations}
            />
          ) : null}
          {inboxItems.length > 0 ? (
            <button
              type="button"
              aria-label={t('rail.inboxAria', { count: inboxItems.length })}
              data-tooltip={t('rail.inboxAria', { count: inboxItems.length })}
              data-tip-side="bottom"
              title=""
              className="kpbl-rail-inbox-pill kpbl-tip"
              onClick={() => {
                const top = inboxItems[0];
                if (top) onSelectInboxSession(top.sessionKey, top.workspaceId);
              }}
            >
              <StatusDot
                status={
                  hasWaitingApproval ? 'waiting_approval' : hasRunning ? 'running' : 'warning'
                }
              />
              <span className="kpbl-tabular">{inboxItems.length}</span>
            </button>
          ) : null}
        </div>
        <div className="kpbl-rail-footer">{railTools}</div>
      </aside>
    );
  }

  return (
    <aside
      aria-label={t('rail.landmark')}
      data-drawer={drawerMode ? 'true' : undefined}
      className="kpbl-nav-rail"
    >
      <div
        data-macos-inset={isMac ? 'true' : undefined}
        className={drawerMode ? 'kpbl-rail-topbar' : 'kpbl-rail-topbar kpbl-drag'}
      >
        {isMac ? null : (
          <span className="kpbl-rail-brand">
            <BrandMark size={20} decorative={true} />
            <span className="kpbl-rail-wordmark">Kapibala</span>
          </span>
        )}
        <span className="kpbl-rail-actions">
          <IconButton
            size="sm"
            icon="magnifying-glass"
            aria-label={t('rail.searchAria')}
            title=""
            data-tooltip={`${t('rail.searchAria')}（${modSymbol}K）`}
            data-tip-side="bottom"
            data-tip-align="end"
            className="kpbl-tip"
            onClick={onOpenCommandPalette}
          />
          <IconButton
            size="sm"
            icon="plus"
            aria-label={t('rail.newChat')}
            disabled={newChatDisabled}
            title=""
            data-tooltip={newChatTooltip}
            data-tip-side="bottom"
            data-tip-align="end"
            className="kpbl-tip"
            onClick={handleNewChatClick}
          />
          <IconButton
            size="sm"
            icon="sidebar"
            aria-label={t('rail.toggle')}
            active={true}
            title=""
            data-tooltip={t('rail.toggle')}
            data-tip-side="bottom"
            data-tip-align="end"
            className="kpbl-tip"
            onClick={onToggleRail}
          />
        </span>
      </div>

      {onOpenAutomations ? (
        <Button
          variant="ghost"
          leadingIcon="alarm"
          aria-pressed={automationsActive}
          aria-label={t('rail.automationsAria')}
          className="kpbl-rail-automations"
          onClick={onOpenAutomations}
        >
          {t('rail.automationsLabel')}
        </Button>
      ) : null}

      <div className="kpbl-rail-scroll">
        {resolvedGtdItems.length > 0 || railViewMode === 'gtd' ? (
          <div className="px-2 pb-1.5">
            <Segmented<'tree' | 'gtd'>
              aria-label={locale === 'en' ? 'Sidebar view mode' : '侧栏视图模式'}
              value={railViewMode}
              options={[
                { value: 'tree', label: locale === 'en' ? 'Projects' : '项目树' },
                { value: 'gtd', label: locale === 'en' ? 'Inbox' : '收件箱' },
              ]}
              onValueChange={setRailViewMode}
            />
          </div>
        ) : null}
        {railViewMode === 'gtd' && liveGtd.error ? <span role="alert">{liveGtd.error}</span> : null}
        {railViewMode === 'gtd' ? (
          resolvedGtdItems.length > 0 ? (
            <GtdSidebarView
              items={resolvedGtdItems}
              ledger={resolvedGtdLedger}
              activeSessionId={activeSessionKey}
              isEn={locale === 'en'}
              onSelectSession={handleSelectGtdSession}
              onPatchLedger={handlePatchGtdLedger}
              onOpenSplit={onOpenSplitSession}
            />
          ) : (
            <p className="kpbl-rail-empty">
              {locale === 'en' ? 'No pending inbox items.' : '当前暂无待办事项。'}
            </p>
          )
        ) : (
          <>
            <InboxSection
              items={inboxItems}
              activeSessionKey={activeSessionKey}
              onSelectSession={onSelectInboxSession}
            />
            <WorkspaceTree
              spaces={spaces}
              hierarchies={hierarchies}
              historiesByWorkspace={historiesByWorkspace}
              activeWorkspaceId={activeWorkspaceId}
              activeSessionKey={activeSessionKey}
              expandedWorkspaces={expandedWorkspaces}
              onToggleWorkspace={onToggleWorkspace}
              onSelectWorkspace={onSelectWorkspace}
              onCreateProject={onCreateProject}
              onNewInWorkspace={onNewInWorkspace}
              onSelectSession={onSelectTreeSession}
              onRenameSession={onRenameSession}
              onTogglePinSession={onTogglePinSession}
              onArchiveSession={onArchiveSession}
              onDeleteSession={onDeleteSession}
              onPageChange={onPageChange}
            />
          </>
        )}
      </div>

      <div className="kpbl-rail-footer">{railTools}</div>
    </aside>
  );
}
