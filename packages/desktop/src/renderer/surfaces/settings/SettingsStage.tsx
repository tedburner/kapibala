import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Output, Workspace } from '../../../shared/contracts.js';
import type { Inspection, RuntimeSnapshot } from '../../../shared/observations.js';
import { useI18n } from '../../i18n.js';
import {
  type SettingsTabId,
  type ThemeMode,
  useSettingsStore,
  useShellStore,
} from '../../stores/index.js';
import { Button, Icon, ModalDialog } from '../../ui/index.js';
import type { SessionTarget } from '../dialogs/index.js';
import type { ArchivedWorkspaceGroup, ManagedWorktreeSummary } from './ArchivesPage.js';
import type { PreferredShellId } from './GeneralPage.js';
import { SettingsPendingApprovalChip } from './SettingsPendingApprovalChip.js';
import { SettingsStageContent } from './SettingsStageContent.js';
import type { ExternalHarnessItem, ExternalTemplateItem } from './external-helpers.js';
import {
  type McpCatalog,
  type PluginsCatalog,
  type SettingsCatalog,
  type SkillsCatalog,
  buildSettingsNavItems,
  groupSettingsNavItems,
  normalizeSettingsTab,
} from './settings-helpers.js';

/**
 * `SettingsStage` 入参契约（020 §3.1.3 & 017 §6.7）：
 * - 作为应用壳主舞台一级全尺寸视图，左侧导航轨采用四大分组十五项设置分类并内置实时搜索框（`Ctrl+F` / `/` 聚焦）；
 * - 兼容历史 `'resources'` 别名自动归一化到 `'skills'`；「常规」页右上角提供 `恢复默认设置` 二次确认入口。
 */
export interface SettingsStageProps {
  readonly tab?: SettingsTabId | string;
  readonly initialTab?: SettingsTabId | string;
  readonly onInitialTabConsumed?: () => void;
  readonly onTabChange?: (tab: SettingsTabId) => void;
  readonly onBack?: () => void;
  readonly onOpenWaitingSession?: (sessionKey: string, workspaceId: string) => void;
  readonly catalog?: SettingsCatalog;
  readonly reloadCatalog?: () => Promise<void>;
  readonly report?: (message: string) => void;
  readonly errorMessage?: string;
  readonly onDismissError?: () => void;
  readonly spaces?: readonly Workspace[];
  readonly onSpacesChanged?: (updated?: Workspace) => Promise<void> | void;
  readonly workspaceId?: string;
  readonly policyWorkspaceId?: string;
  readonly activeSessionScope?: { readonly workspaceId: string; readonly sessionId: string };
  readonly currentSessionMode?: 'Approval' | 'Plan' | 'Auto' | 'FullAccess';
  readonly onEnableFullAccess?: () => Promise<void>;
  readonly archiveRevision?: number;
  readonly onArchivedChanged?: () => void;
  readonly onOpenRestoredConversation?: (space: Workspace, conversationId: string) => void;
  readonly onRequestDelete?: (target: SessionTarget) => void;
  readonly onPruneWorktrees?: () => Promise<number>;
  readonly hostDown?: boolean;
  readonly runtime?: RuntimeSnapshot;
  readonly inspection?: Inspection;
  readonly activeTerminalsCount?: number;
  readonly appInfo?: Output<'app.getInfo'>;
  readonly preferredShell?: PreferredShellId;
  readonly onPreferredShellChange?: (shell: PreferredShellId) => void;
  readonly initialTheme?: ThemeMode;
  readonly initialHarnesses?: readonly ExternalHarnessItem[];
  readonly initialTemplates?: readonly ExternalTemplateItem[];
  readonly initialMcp?: McpCatalog;
  readonly initialSkills?: SkillsCatalog;
  readonly initialPlugins?: PluginsCatalog;
  readonly initialArchivedGroups?: readonly ArchivedWorkspaceGroup[];
  readonly managedWorktrees?: readonly ManagedWorktreeSummary[];
}

/**
 * Kapibala UI 2.0 壳内设置与代理中心主舞台视图（`SettingsStage`）。
 */
export function SettingsStage({
  tab: controlledTab,
  initialTab,
  onInitialTabConsumed,
  onTabChange,
  onBack,
  onOpenWaitingSession,
  catalog,
  reloadCatalog,
  report,
  errorMessage,
  onDismissError,
  spaces,
  onSpacesChanged,
  workspaceId,
  policyWorkspaceId,
  activeSessionScope,
  currentSessionMode,
  onEnableFullAccess,
  archiveRevision,
  onArchivedChanged,
  onOpenRestoredConversation,
  onRequestDelete,
  onPruneWorktrees,
  hostDown = false,
  runtime,
  inspection,
  activeTerminalsCount,
  appInfo,
  preferredShell,
  onPreferredShellChange,
  initialTheme,
  initialHarnesses,
  initialTemplates,
  initialMcp,
  initialSkills,
  initialPlugins,
  initialArchivedGroups,
  managedWorktrees,
}: SettingsStageProps) {
  const { locale, t } = useI18n();
  const resetGeneralPreferences = useSettingsStore((s) => s.resetGeneralPreferences);
  const storeTab = useShellStore((s) => s.settingsTab);
  const [uncontrolledTab, setUncontrolledTab] = useState<SettingsTabId>(() =>
    initialTab ? normalizeSettingsTab(initialTab) : storeTab,
  );
  const [navQuery, setNavQuery] = useState('');
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const cancelResetRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const mainRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const baseId = useId();

  const navItems = useMemo(() => buildSettingsNavItems(locale), [locale]);
  const navGroups = useMemo(
    () => groupSettingsNavItems(navItems, locale, navQuery),
    [navItems, locale, navQuery],
  );
  const visibleItems = useMemo(() => navGroups.flatMap((group) => group.items), [navGroups]);

  useEffect(() => {
    if (!initialTab) return;
    const normalized = normalizeSettingsTab(initialTab);
    setUncontrolledTab(normalized);
    useShellStore.getState().setSettingsTab(normalized);
    onInitialTabConsumed?.();
  }, [initialTab, onInitialTabConsumed]);

  useEffect(() => {
    if (!controlledTab && !initialTab) setUncontrolledTab(storeTab);
  }, [controlledTab, initialTab, storeTab]);
  const activeTab: SettingsTabId = controlledTab
    ? normalizeSettingsTab(controlledTab)
    : uncontrolledTab;
  const activeMeta = navItems.find((item) => item.id === activeTab) ?? navItems[0]!;
  const visibleActiveIndex = visibleItems.findIndex((item) => item.id === activeMeta.id);
  const panelId = `${baseId}-panel-${activeMeta.id}`;
  const activeTabDomId = `${baseId}-tab-${activeMeta.id}`;
  const headingId = `${baseId}-heading-${activeMeta.id}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 切换设置分类时恢复正文顶部，滚动容器会复用。
  useEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [activeTab]);
  function selectTab(nextTab: SettingsTabId): void {
    setUncontrolledTab(nextTab);
    useShellStore.getState().setSettingsTab(nextTab);
    onTabChange?.(nextTab);
  }
  function handleBack(): void {
    useShellStore.getState().returnToWorkspace();
    onBack?.();
  }

  function handleStageKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
    if (typeof document !== 'undefined' && document.querySelector('dialog[open]')) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      searchInputRef.current?.focus();
      return;
    }
    const target = event.target as HTMLElement | null;
    const tag = target?.tagName;
    if (
      event.key === '/' &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      tag !== 'INPUT' &&
      tag !== 'TEXTAREA' &&
      tag !== 'SELECT' &&
      !target?.isContentEditable
    ) {
      event.preventDefault();
      searchInputRef.current?.focus();
    }
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && visibleItems.length > 0) {
      event.preventDefault();
      const first = visibleItems[0];
      if (first) selectTab(first.id);
    } else if (event.key === 'ArrowDown' && visibleItems.length > 0) {
      event.preventDefault();
      tabRefs.current[Math.max(visibleActiveIndex, 0)]?.focus();
    } else if (event.key === 'Escape' && navQuery) {
      event.preventDefault();
      setNavQuery('');
    }
  }

  function handleTabListKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const total = visibleItems.length;
    if (total === 0) return;
    const focusedIdx =
      typeof document !== 'undefined'
        ? tabRefs.current.findIndex((el) => el === document.activeElement)
        : -1;
    const current = focusedIdx >= 0 ? focusedIdx : visibleActiveIndex >= 0 ? visibleActiveIndex : 0;
    let nextIdx = -1;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      nextIdx = (current + 1) % total;
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      nextIdx = (current - 1 + total) % total;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = total - 1;
    }
    if (nextIdx >= 0) {
      event.preventDefault();
      const target = visibleItems[nextIdx];
      if (target) {
        tabRefs.current[nextIdx]?.focus();
        selectTab(target.id);
      }
    }
  }

  let runningIndex = 0;

  return (
    <section
      aria-label={t('settings.landmark')}
      className="kpbl-settings-stage"
      onKeyDown={handleStageKeyDown}
    >
      <aside aria-label={t('settings.railAria')} className="kpbl-settings-rail">
        <Button
          variant="ghost"
          size="md"
          leadingIcon="arrow-left"
          aria-label={t('settings.backBtn')}
          className="kpbl-settings-back-btn"
          onClick={handleBack}
        >
          {t('settings.backBtn')}
        </Button>

        <SettingsPendingApprovalChip
          onReturnToWorkspace={handleBack}
          onOpenWaitingSession={onOpenWaitingSession}
        />

        <div className="kpbl-settings-search">
          <Icon name="magnifying-glass" size={14} />
          <input
            ref={searchInputRef}
            type="search"
            value={navQuery}
            onChange={(e) => setNavQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            aria-label={t('settings.searchAria')}
            placeholder={t('settings.searchPlaceholder')}
            className="kpbl-settings-search-input"
          />
          {!navQuery ? <kbd className="kpbl-settings-search-kbd">/</kbd> : null}
        </div>

        <div
          role="tablist"
          aria-orientation="vertical"
          aria-label={t('settings.tablistAria')}
          className="kpbl-settings-tablist"
          onKeyDown={handleTabListKeyDown}
        >
          {navGroups.length === 0 ? (
            <p className="kpbl-settings-search-empty">{t('settings.searchEmpty')}</p>
          ) : (
            navGroups.map((group) => (
              <div key={group.id} className="kpbl-settings-nav-group">
                <div className="kpbl-settings-nav-group-label">{group.label}</div>
                {group.items.map((item) => {
                  const idx = runningIndex++;
                  const selected = item.id === activeMeta.id;
                  return (
                    <button
                      key={item.id}
                      ref={(node) => {
                        tabRefs.current[idx] = node;
                      }}
                      id={`${baseId}-tab-${item.id}`}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-controls={selected ? panelId : undefined}
                      tabIndex={selected || (visibleActiveIndex === -1 && idx === 0) ? 0 : -1}
                      className="kpbl-settings-tab"
                      title={item.label}
                      onClick={() => selectTab(item.id)}
                    >
                      <Icon name={item.icon} size={16} />
                      <span className="kpbl-settings-tab-label">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </aside>

      <div ref={mainRef} className="kpbl-settings-main">
        <div data-wide={activeMeta.wide ? 'true' : undefined} className="kpbl-settings-container">
          <header className="kpbl-settings-page-header">
            <div className="kpbl-settings-page-header-row">
              <h2 id={headingId} className="kpbl-settings-page-title">
                {activeMeta.label}
              </h2>
              {activeMeta.id === 'general' ? (
                <Button
                  variant="ghost"
                  size="xs"
                  leadingIcon="arrow-clockwise"
                  onClick={() => setResetConfirmOpen(true)}
                >
                  {t('general.resetBtn')}
                </Button>
              ) : null}
            </div>
            <p className="kpbl-settings-page-desc">{activeMeta.description}</p>
          </header>

          {errorMessage ? (
            <div role="alert" className="kpbl-settings-banner" data-tone="danger">
              <span>{errorMessage}</span>
              {onDismissError ? (
                <Button variant="ghost" size="xs" onClick={onDismissError}>
                  {t('settings.dismissError')}
                </Button>
              ) : null}
            </div>
          ) : null}

          {hostDown ? (
            <div role="alert" className="kpbl-settings-banner" data-tone="danger">
              <span>{t('settings.hostDown')}</span>
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  if (typeof window !== 'undefined' && window.kapibala) {
                    void window.kapibala.app.reconnect().catch((err: unknown) => {
                      report?.(err instanceof Error ? err.message : '重新连接请求失败。');
                    });
                  }
                }}
              >
                {t('settings.reconnect')}
              </Button>
            </div>
          ) : null}

          <div
            role="tabpanel"
            id={panelId}
            aria-labelledby={visibleActiveIndex >= 0 ? activeTabDomId : headingId}
          >
            <SettingsStageContent
              tab={activeMeta.id}
              appInfo={appInfo}
              initialTheme={initialTheme}
              preferredShell={preferredShell}
              onPreferredShellChange={onPreferredShellChange}
              report={report}
              catalog={catalog}
              reloadCatalog={reloadCatalog}
              hostDown={hostDown}
              workspaceId={workspaceId}
              policyWorkspaceId={policyWorkspaceId}
              spaces={spaces}
              activeSessionScope={activeSessionScope}
              currentSessionMode={currentSessionMode}
              onSpacesChanged={onSpacesChanged}
              onEnableFullAccess={onEnableFullAccess}
              archiveRevision={archiveRevision}
              initialArchivedGroups={initialArchivedGroups}
              managedWorktrees={managedWorktrees}
              onArchivedChanged={onArchivedChanged}
              onOpenRestoredConversation={onOpenRestoredConversation}
              onRequestDelete={onRequestDelete}
              onPruneWorktrees={onPruneWorktrees}
              runtime={runtime}
              inspection={inspection}
              activeTerminalsCount={activeTerminalsCount}
              initialHarnesses={initialHarnesses}
              initialTemplates={initialTemplates}
              initialMcp={initialMcp}
              initialSkills={initialSkills}
              initialPlugins={initialPlugins}
            />
          </div>
        </div>
      </div>

      <ModalDialog
        open={resetConfirmOpen}
        onOpenChange={setResetConfirmOpen}
        title={t('general.resetTitle')}
        description={t('general.resetDesc')}
        closeLabel={t('general.cancel')}
        initialFocusRef={cancelResetRef}
        footer={
          <>
            <Button
              ref={cancelResetRef}
              variant="outline"
              onClick={() => setResetConfirmOpen(false)}
            >
              {t('general.cancel')}
            </Button>
            <Button
              variant="solid"
              onClick={() => {
                setResetConfirmOpen(false);
                onPreferredShellChange?.('auto');
                void resetGeneralPreferences().catch((err: unknown) =>
                  report?.(err instanceof Error ? err.message : '重置常规设置失败。'),
                );
              }}
            >
              {t('general.resetConfirm')}
            </Button>
          </>
        }
      />
    </section>
  );
}
