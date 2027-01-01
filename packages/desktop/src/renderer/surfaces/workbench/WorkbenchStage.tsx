import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { StoreApi } from 'zustand';
import type { UnifiedApprovalItem } from '../../adapters/index.js';
import { useI18n } from '../../i18n.js';
import {
  CONTEXT_TAB_ID,
  type ShellStoreState,
  WORKBENCH_TAB_LABELS,
  type WorkbenchPanelKind,
  type WorkbenchTab,
  selectSessionWorkbench,
  useSettingsStore,
  useShellStore,
} from '../../stores/index.js';
import { ActionMenu, Icon, IconButton } from '../../ui/index.js';
import { DiffTab, type DiffTabProps } from './DiffTab.js';
import { FilesWorkspace, type FilesWorkspaceInputs } from './FilesWorkspace.js';
import { InspectorTab, type InspectorTabProps } from './InspectorTab.js';
import type { PreviewTabProps } from './PreviewTab.js';
import { SwarmTab, type SwarmTabProps } from './SwarmTab.js';
import { TerminalCloseConfirmDialog } from './TerminalCloseConfirmDialog.js';
import { TerminalTab, type TerminalTabProps } from './TerminalTab.js';
import { WorkbenchStartPage } from './WorkbenchStartPage.js';
import { ContextTab, type ContextTabProps } from './context/ContextTab.js';
import {
  WORKBENCH_CATALOG,
  WORKBENCH_TAB_ICONS,
  workbenchShortcutLabel,
  workbenchTabLabels,
} from './workbench-catalog.js';

/** 会话工作台常驻上下文，终端以 hidden 切换保持进程，其余标签按需挂载。 */
export interface WorkbenchStageProps {
  readonly sessionKey: string;
  /** 启动台变体：隐藏常驻上下文与起始页，文件工作区即唯一面板。 */
  readonly variant?: 'session' | 'launchpad';
  readonly shellStore?: StoreApi<ShellStoreState>;
  readonly diffProps?: DiffTabProps;
  readonly previewProps?: PreviewTabProps;
  readonly filesProps?: FilesWorkspaceInputs;
  readonly terminalProps?: Omit<TerminalTabProps, 'sessionKey'>;
  readonly inspectorProps?: InspectorTabProps;
  readonly swarmProps?: SwarmTabProps;
  readonly contextProps?: ContextTabProps;
  readonly onCloseWorkbench?: () => void;
}

/** 右侧可调宽工程工作台：常驻上下文 + 按需打开的变更/文件/终端/诊断标签。 */
export function WorkbenchStage({
  sessionKey,
  variant = 'session',
  shellStore = useShellStore,
  diffProps,
  previewProps,
  filesProps,
  terminalProps,
  inspectorProps,
  swarmProps,
  contextProps,
  onCloseWorkbench,
}: WorkbenchStageProps) {
  const { locale, t } = useI18n();
  const isLaunchpad = variant === 'launchpad';
  const confirmCloseActiveTerminal = useSettingsStore((s) => s.confirmations.closeActiveTerminal);
  const baseId = useId();
  const tabRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const [pendingCloseTermTabId, setPendingCloseTermTabId] = useState<string>();
  const tabLabels = useMemo(() => workbenchTabLabels(locale, t), [locale, t]);

  const storeSessionState = useSyncExternalStore(
    shellStore.subscribe,
    () => selectSessionWorkbench(shellStore.getState(), sessionKey),
    () => selectSessionWorkbench(shellStore.getState(), sessionKey),
  );
  const sessionTabs = storeSessionState.tabs;
  const filesTab = sessionTabs.find((tab) => tab.kind === 'files');
  const visibleTabs = useMemo<readonly WorkbenchTab[]>(() => {
    if (isLaunchpad) {
      return [filesTab ?? { id: 'files', kind: 'files', title: tabLabels.files }];
    }
    const contextTab: WorkbenchTab = {
      id: CONTEXT_TAB_ID,
      kind: 'context',
      title: tabLabels.context,
    };
    return [contextTab, ...sessionTabs];
  }, [filesTab, isLaunchpad, sessionTabs, tabLabels.context, tabLabels.files]);

  const requestedTabId = isLaunchpad ? (filesTab?.id ?? 'files') : storeSessionState.activeTabId;
  const activeTab =
    requestedTabId === CONTEXT_TAB_ID
      ? visibleTabs[0]
      : visibleTabs.find((tab) => tab.id === requestedTabId);
  const activePanelKind = activeTab?.kind;
  const activeTabId = activeTab?.id ?? '';
  const showStartPage = !isLaunchpad && !activeTab;
  const hasOpenTerminal = sessionTabs.some((tab) => tab.kind === 'terminal');

  /**
   * 标签条横向溢出示能：隐藏滚动条下以两端渐隐提示「还有未展示标签」，
   * 并在切换/增删标签时把选中项自动滚入可视区。
   */
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const [tablistOverflow, setTablistOverflow] = useState({ start: false, end: false });
  const syncTablistOverflow = useCallback(() => {
    const element = tablistRef.current;
    if (!element) return;
    setTablistOverflow({
      start: element.scrollLeft > 1,
      end: element.scrollLeft + element.clientWidth < element.scrollWidth - 1,
    });
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: visibleTabs 增删会改变 scrollWidth，必须重算两端渐隐；syncTablistOverflow 为稳定引用。
  useEffect(() => {
    syncTablistOverflow();
    const element = tablistRef.current;
    const ro =
      typeof ResizeObserver !== 'undefined' && element
        ? new ResizeObserver(syncTablistOverflow)
        : null;
    if (ro && element) ro.observe(element);
    window.addEventListener('resize', syncTablistOverflow);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', syncTablistOverflow);
    };
  }, [visibleTabs, syncTablistOverflow]);

  useEffect(() => {
    if (!activeTabId) return;
    tabRefs.current.get(activeTabId)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    syncTablistOverflow();
  }, [activeTabId, syncTablistOverflow]);

  const selectTab = (tab: WorkbenchTab) => {
    const api = shellStore.getState();
    if (tab.kind === 'files' && !sessionTabs.some((item) => item.id === tab.id)) {
      api.openWorkbenchTab(sessionKey, { kind: 'files' });
      return;
    }
    api.setActiveWorkbenchTab(sessionKey, tab.id);
  };

  const openPanel = (kind: WorkbenchPanelKind) => {
    const api = shellStore.getState();
    if (kind === 'context') {
      api.setActiveWorkbenchTab(sessionKey, CONTEXT_TAB_ID);
      return;
    }
    api.openWorkbenchTab(sessionKey, { kind });
  };

  const executeCloseSingleTab = (tabId: string, closeRunningTerminals = false) => {
    setPendingCloseTermTabId(undefined);
    if (closeRunningTerminals && terminalProps?.onCloseTerminal) {
      for (const term of terminalProps.terminals ?? []) {
        terminalProps.onCloseTerminal(term.id);
      }
    }
    shellStore.getState().closeWorkbenchTab(sessionKey, tabId);
  };

  const handleCloseSingleTab = (tab: WorkbenchTab) => {
    const hasRunningPty =
      tab.kind === 'terminal' &&
      Boolean(
        terminalProps?.terminals?.some(
          (term) => term.status === 'running' || term.status === 'starting',
        ),
      );
    if (hasRunningPty && confirmCloseActiveTerminal) {
      setPendingCloseTermTabId(tab.id);
      return;
    }
    executeCloseSingleTab(tab.id, tab.kind === 'terminal');
  };

  const handleCloseWorkbench = () => {
    if (onCloseWorkbench) {
      onCloseWorkbench();
      return;
    }
    shellStore.getState().setWorkbenchOpen(sessionKey, false);
  };

  const handleTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (visibleTabs.length === 0) return;
    const currentIdx = Math.max(
      0,
      visibleTabs.findIndex((tab) => tab.id === activeTabId),
    );
    let nextIdx: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIdx = (currentIdx + 1) % visibleTabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIdx = (currentIdx - 1 + visibleTabs.length) % visibleTabs.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = visibleTabs.length - 1;
    }
    if (nextIdx === null) return;
    event.preventDefault();
    const target = visibleTabs[nextIdx];
    if (target) {
      tabRefs.current.get(target.id)?.focus();
      selectTab(target);
    }
  };

  const tabIdFor = (id: string) => `${baseId}-tab-${id}`;
  const panelIdFor = (kind: WorkbenchPanelKind) => `${baseId}-panel-${kind}`;

  const diffPayload = sessionTabs.find((tab) => tab.kind === 'diff')?.payload;
  const terminalPayload = sessionTabs.find((tab) => tab.kind === 'terminal')?.payload;
  const inspectorPayload = sessionTabs.find((tab) => tab.kind === 'inspector')?.payload;
  const mergedInspectorApproval =
    inspectorProps?.selectedApproval ??
    (inspectorPayload?.approval as UnifiedApprovalItem | undefined);
  const panelSequence = showStartPage ? 'start' : (activePanelKind ?? 'start');

  return (
    <aside aria-label={t('workbench.landmark')} className="kpbl-workbench-stage">
      <header className="kpbl-workbench-header">
        <div className="kpbl-workbench-tablist-wrap">
          <div className="kpbl-workbench-tablist-area">
            <span
              aria-hidden="true"
              className="kpbl-workbench-tab-fade"
              data-side="start"
              data-visible={tablistOverflow.start ? 'true' : 'false'}
            />
            <span
              aria-hidden="true"
              className="kpbl-workbench-tab-fade"
              data-side="end"
              data-visible={tablistOverflow.end ? 'true' : 'false'}
            />
            <div
              ref={tablistRef}
              role="tablist"
              aria-label={t('workbench.tablistAria')}
              className="kpbl-workbench-tablist"
              onScroll={syncTablistOverflow}
              onKeyDown={handleTabListKeyDown}
            >
              {visibleTabs.map((tab) => {
                const isPinned = tab.kind === 'context';
                const isSelected = tab.id === activeTabId;
                const title =
                  tab.title === WORKBENCH_TAB_LABELS[tab.kind] ? tabLabels[tab.kind] : tab.title;
                return (
                  <div
                    key={tab.id}
                    data-selected={isSelected ? 'true' : undefined}
                    data-pinned={isPinned ? 'true' : undefined}
                    className="kpbl-workbench-tab-slot"
                  >
                    <button
                      ref={(node) => {
                        if (node) tabRefs.current.set(tab.id, node);
                        else tabRefs.current.delete(tab.id);
                      }}
                      id={tabIdFor(tab.id)}
                      type="button"
                      role="tab"
                      aria-label={title}
                      aria-selected={isSelected}
                      aria-controls={isSelected ? panelIdFor(tab.kind) : undefined}
                      tabIndex={isSelected || (!activeTab && isPinned) ? 0 : -1}
                      className="kpbl-workbench-tab"
                      title={title}
                      onClick={() => selectTab(tab)}
                    >
                      <Icon name={WORKBENCH_TAB_ICONS[tab.kind]} size={14} />
                      <span>{title}</span>
                    </button>
                    {isPinned || isLaunchpad ? null : (
                      <IconButton
                        size="xs"
                        icon="x"
                        className="kpbl-workbench-tab-close"
                        aria-label={locale === 'en' ? `Close ${title} tab` : `关闭${title}标签`}
                        onClick={() => handleCloseSingleTab(tab)}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {isLaunchpad ? null : (
            <ActionMenu
              label={t('workbench.newTabAria')}
              iconOnly
              placement="bottom-end"
              items={WORKBENCH_CATALOG.map((entry) => ({
                id: entry.kind,
                label: t(entry.labelKey),
                icon: entry.icon,
                shortcut: workbenchShortcutLabel(entry.kind),
                onSelect: () => {
                  openPanel(entry.kind);
                  const tabs = selectSessionWorkbench(shellStore.getState(), sessionKey);
                  requestAnimationFrame(() => tabRefs.current.get(tabs.activeTabId)?.focus());
                },
              }))}
              renderTrigger={({ toggle, 'aria-expanded': expanded, 'aria-haspopup': hasPopup }) => (
                <IconButton
                  size="sm"
                  icon="plus"
                  aria-label={t('workbench.newTabAria')}
                  aria-expanded={expanded}
                  aria-haspopup={hasPopup}
                  title=""
                  data-tooltip={t('workbench.newTabAria')}
                  data-tip-side="bottom"
                  className={expanded ? undefined : 'kpbl-tip'}
                  onClick={toggle}
                />
              )}
            />
          )}
        </div>

        <span className="kpbl-workbench-actions">
          <span className="kpbl-workbench-close-group">
            <IconButton
              size="sm"
              icon="x"
              aria-label={t('workbench.closeAria')}
              title=""
              data-tooltip={t('workbench.closeAria')}
              data-tip-side="bottom"
              data-tip-align="end"
              className="kpbl-tip"
              onClick={handleCloseWorkbench}
            />
          </span>
        </span>
      </header>

      <div className="kpbl-workbench-body" data-panel={panelSequence}>
        {showStartPage ? <WorkbenchStartPage onSelect={openPanel} /> : null}

        {activePanelKind && activePanelKind !== 'terminal' ? (
          <div
            role="tabpanel"
            id={panelIdFor(activePanelKind)}
            aria-labelledby={tabIdFor(activeTabId)}
            className="kpbl-workbench-panel"
          >
            {activePanelKind === 'diff' ? (
              <DiffTab
                key={sessionKey}
                {...diffProps}
                sessionKey={sessionKey}
                selectedFilePath={
                  diffProps?.selectedFilePath ??
                  (typeof diffPayload?.filePath === 'string' ? diffPayload.filePath : undefined)
                }
                selectedCheckpointOrdinal={
                  diffProps?.selectedCheckpointOrdinal ??
                  (typeof diffPayload?.turnOrdinal === 'number'
                    ? diffPayload.turnOrdinal
                    : undefined)
                }
              />
            ) : activePanelKind === 'files' ? (
              <FilesWorkspace
                key={sessionKey}
                filesProps={filesProps}
                previewProps={previewProps}
                documents={storeSessionState.documents}
                activeDocumentId={storeSessionState.activeDocumentId}
                onOpenDocument={(input) =>
                  shellStore.getState().openWorkbenchDocument(sessionKey, input)
                }
                onActivateDocument={(id) =>
                  shellStore.getState().activateWorkbenchDocument(sessionKey, id)
                }
                onCloseDocument={(id) =>
                  shellStore.getState().closeWorkbenchDocument(sessionKey, id)
                }
              />
            ) : activePanelKind === 'swarm' ? (
              <SwarmTab key={swarmProps?.scopeKey ?? sessionKey} {...swarmProps} />
            ) : activePanelKind === 'context' ? (
              <ContextTab key={sessionKey} {...contextProps} />
            ) : (
              <InspectorTab
                {...inspectorProps}
                selectedCallId={
                  inspectorProps?.selectedCallId ??
                  (typeof inspectorPayload?.callId === 'string'
                    ? inspectorPayload.callId
                    : undefined)
                }
                selectedApproval={mergedInspectorApproval}
              />
            )}
          </div>
        ) : null}

        {hasOpenTerminal ? (
          <div
            role="tabpanel"
            id={panelIdFor('terminal')}
            aria-labelledby={tabIdFor('terminal')}
            hidden={activePanelKind !== 'terminal'}
            data-keepalive="terminal"
            className="kpbl-workbench-panel"
          >
            <TerminalTab
              {...terminalProps}
              sessionKey={sessionKey}
              isVisible={activePanelKind === 'terminal'}
              activeTerminalId={
                terminalProps?.activeTerminalId ??
                (typeof terminalPayload?.terminalId === 'string'
                  ? terminalPayload.terminalId
                  : undefined)
              }
            />
          </div>
        ) : null}
      </div>

      <TerminalCloseConfirmDialog
        open={Boolean(pendingCloseTermTabId)}
        onCancel={() => setPendingCloseTermTabId(undefined)}
        onConfirm={() => {
          if (pendingCloseTermTabId) executeCloseSingleTab(pendingCloseTermTabId, true);
        }}
      />
    </aside>
  );
}
