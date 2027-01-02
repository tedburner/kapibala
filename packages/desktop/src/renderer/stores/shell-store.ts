import { create } from 'zustand';
import {
  CONTEXT_TAB_ID,
  DEFAULT_SESSION_WORKBENCH_STATE,
  type OpenWorkbenchDocumentInput,
  type OpenWorkbenchTabInput,
  type SessionWorkbenchState,
  WORKBENCH_TAB_ORDER,
  type WorkbenchPanelKind,
  type WorkbenchTab,
  applyOpenDocument,
  buildCanonicalTab,
  buildDocument,
  clampWorkbenchRatio,
  derivePreviewDocument,
} from './workbench-model.js';

/** 导出工作台模型，保持既有消费者零破坏。 */
export {
  CONTEXT_TAB_ID,
  DEFAULT_SESSION_WORKBENCH_STATE,
  type OpenWorkbenchDocumentInput,
  type OpenWorkbenchTabInput,
  type SessionWorkbenchState,
  WORKBENCH_TAB_LABELS,
  WORKBENCH_TAB_ORDER,
  type WorkbenchDocument,
  type WorkbenchDocumentKind,
  type WorkbenchPanelKind,
  type WorkbenchTab,
  type WorkbenchTabKind,
} from './workbench-model.js';

/** 主舞台顶层视图面：工作台会话舞台、壳内整页设置中心与洞察大盘同级互斥（017 §0 铁律 3 & §5.1）。 */
export type ActiveSurface = 'workspace' | 'settings' | 'insights' | 'automations';

/** 壳内设置与代理中心的四大分组十五项二级导航标识（020 §3.1.3）。 */
export type SettingsTabId =
  | 'general'
  | 'providers'
  | 'routing'
  | 'pool'
  | 'agents'
  | 'skills'
  | 'mcp'
  | 'plugins'
  | 'external'
  | 'memory'
  | 'hooks'
  | 'lsp'
  | 'channels'
  | 'permissions'
  | 'privacy'
  | 'archives'
  | 'diagnostics'
  | 'remote';

/** `ShellStore` 状态与动作契约：纯易失 UI 拓扑状态，不直接持有磁盘持久化真源。 */
export interface ShellStoreState {
  readonly activeSurface: ActiveSurface;
  /** 当前窗口绑定的主机：`null` 表示本机，非空字符串表示远端主机 `hostId`。 */
  readonly activeHostId: string | null;
  readonly settingsTab: SettingsTabId;
  readonly railOpen: boolean;
  readonly railViewMode: 'tree' | 'gtd';
  readonly narrowRailDrawerOpen: boolean;
  readonly commandPaletteOpen: boolean;
  readonly workbenchBySession: Readonly<Record<string, SessionWorkbenchState>>;
  /** 在当前窗口内切换本机或已配对的远端主机，不再弹出独立窗口。 */
  selectHost: (hostId: string | null) => void;
  openSettings: (tab?: SettingsTabId) => void;
  /** 切换到一级洞察大盘；与设置中心互斥，左侧导航轨保持可见。 */
  openInsights: () => void;
  /** 切换到一级自动化与定时任务主视图；与设置中心及洞察大盘互斥。 */
  openAutomations: () => void;
  returnToWorkspace: () => void;
  toggleSettings: (tab?: SettingsTabId) => void;
  setSettingsTab: (tab: SettingsTabId) => void;
  setRailOpen: (open: boolean) => void;
  setRailViewMode: (mode: 'tree' | 'gtd') => void;
  openInboxView: (viewportWidth?: number) => void;
  setNarrowRailDrawerOpen: (open: boolean) => void;
  toggleRail: (viewportWidth?: number) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  toggleCommandPalette: () => void;
  openWorkbenchTab: (sessionKey: string, input: OpenWorkbenchTabInput) => void;
  closeWorkbenchTab: (sessionKey: string, tabId: string) => void;
  setActiveWorkbenchTab: (sessionKey: string, tabId: string) => void;
  setWorkbenchOpen: (sessionKey: string, open: boolean) => void;
  setWorkbenchWidthRatio: (sessionKey: string, ratio: number, containerWidth?: number) => void;
  toggleWorkbench: (sessionKey: string) => void;
  activateTabByIndex: (sessionKey: string, index: number) => void;
  /** 打开文档并确保 `files` 标签就位；重复打开同路径时复用原文档并更新载荷。 */
  openWorkbenchDocument: (sessionKey: string, input: OpenWorkbenchDocumentInput) => void;
  closeWorkbenchDocument: (sessionKey: string, documentId: string) => void;
  activateWorkbenchDocument: (sessionKey: string, documentId: string) => void;
  /** 会话关闭、归档或删除后清理对应工作台标签与载荷快照，防止长会话多项目使用下内存无界增长。 */
  clearSessionWorkbench: (sessionKey: string) => void;
  closeTopmostLayerOnEscape: (context?: {
    readonly sessionKey?: string | null;
    readonly viewportWidth?: number;
  }) => boolean;
}

/** 查询指定 `sessionKey` 的工作台状态；未初始化时返回冻结默认快照。 */
export function selectSessionWorkbench(
  state: Pick<ShellStoreState, 'workbenchBySession'>,
  sessionKey: string | null | undefined,
): SessionWorkbenchState {
  if (!sessionKey) return DEFAULT_SESSION_WORKBENCH_STATE;
  return state.workbenchBySession[sessionKey] ?? DEFAULT_SESSION_WORKBENCH_STATE;
}

/** 创建隔离的 `ShellStore` 实例，支持单测独立构造。 */
export function createShellStore(initial?: Partial<Pick<ShellStoreState, 'railOpen'>>) {
  return create<ShellStoreState>((set, get) => ({
    activeSurface: 'workspace',
    activeHostId: null,
    settingsTab: 'general',
    railOpen: initial?.railOpen ?? true,
    railViewMode: 'tree',
    narrowRailDrawerOpen: false,
    commandPaletteOpen: false,
    workbenchBySession: {},

    selectHost: (hostId) =>
      set({
        activeHostId: hostId,
        activeSurface: 'workspace',
        narrowRailDrawerOpen: false,
      }),

    openSettings: (tab) =>
      set((state) => ({
        activeSurface: 'settings',
        settingsTab: tab ?? state.settingsTab,
        narrowRailDrawerOpen: false,
        commandPaletteOpen: false,
      })),

    returnToWorkspace: () => set({ activeSurface: 'workspace' }),

    openInsights: () =>
      set({
        activeSurface: 'insights',
        narrowRailDrawerOpen: false,
        commandPaletteOpen: false,
      }),

    openAutomations: () =>
      set({
        activeSurface: 'automations',
        narrowRailDrawerOpen: false,
        commandPaletteOpen: false,
      }),

    toggleSettings: (tab) =>
      set((state) =>
        state.activeSurface === 'settings' && (!tab || tab === state.settingsTab)
          ? { activeSurface: 'workspace' }
          : {
              activeSurface: 'settings',
              settingsTab: tab ?? state.settingsTab,
              narrowRailDrawerOpen: false,
              commandPaletteOpen: false,
            },
      ),

    setSettingsTab: (tab) => set({ activeSurface: 'settings', settingsTab: tab }),

    setRailOpen: (open) => set({ railOpen: open }),
    setRailViewMode: (mode) => set({ railViewMode: mode }),
    openInboxView: (w) =>
      set({
        activeSurface: 'workspace',
        railViewMode: 'gtd',
        commandPaletteOpen: false,
        ...(w !== undefined && w < 1024 ? { narrowRailDrawerOpen: true } : { railOpen: true }),
      }),
    setNarrowRailDrawerOpen: (open) => set({ narrowRailDrawerOpen: open }),
    toggleRail: (viewportWidth) =>
      set((state) =>
        viewportWidth !== undefined && viewportWidth < 1024
          ? { narrowRailDrawerOpen: !state.narrowRailDrawerOpen }
          : { railOpen: !state.railOpen },
      ),

    setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),
    toggleCommandPalette: () => set((state) => ({ commandPaletteOpen: !state.commandPaletteOpen })),
    openWorkbenchTab: (sessionKey, input) => {
      if (!sessionKey) return;
      set((state) => {
        const current = state.workbenchBySession[sessionKey] ?? DEFAULT_SESSION_WORKBENCH_STATE;
        if (input.kind === 'context') {
          return {
            workbenchBySession: {
              ...state.workbenchBySession,
              [sessionKey]: { ...current, open: true, activeTabId: CONTEXT_TAB_ID },
            },
          };
        }
        if (input.kind === 'preview') {
          const document = derivePreviewDocument(input);
          if (!document) {
            const filesTab =
              current.tabs.find((tab) => tab.kind === 'files') ??
              buildCanonicalTab({ kind: 'files' });
            const tabs = current.tabs.some((tab) => tab.kind === 'files')
              ? current.tabs
              : [...current.tabs, filesTab];
            return {
              workbenchBySession: {
                ...state.workbenchBySession,
                [sessionKey]: { ...current, open: true, tabs, activeTabId: filesTab.id },
              },
            };
          }
          return {
            workbenchBySession: {
              ...state.workbenchBySession,
              [sessionKey]: applyOpenDocument(current, document),
            },
          };
        }
        const incoming = buildCanonicalTab({ ...input, kind: input.kind });
        const existingIndex = current.tabs.findIndex((tab) => tab.kind === incoming.kind);
        let nextTabs: WorkbenchTab[];
        let activeTabId: string;
        if (existingIndex >= 0) {
          const matched = current.tabs[existingIndex] as WorkbenchTab;
          const merged: WorkbenchTab = {
            ...matched,
            title: input.title ?? matched.title,
            targetKey: input.targetKey ?? matched.targetKey,
            payload: input.payload ?? matched.payload,
          };
          nextTabs = current.tabs.map((tab, idx) => (idx === existingIndex ? merged : tab));
          activeTabId = merged.id;
        } else {
          nextTabs = [...current.tabs, incoming];
          activeTabId = incoming.id;
        }
        return {
          workbenchBySession: {
            ...state.workbenchBySession,
            [sessionKey]: {
              ...current,
              open: true,
              tabs: nextTabs,
              activeTabId,
            },
          },
        };
      });
    },

    closeWorkbenchTab: (sessionKey, tabId) => {
      if (!sessionKey || tabId === CONTEXT_TAB_ID) return;
      set((state) => {
        const current = state.workbenchBySession[sessionKey];
        if (!current) return state;
        const idx = current.tabs.findIndex((tab) => tab.id === tabId);
        if (idx < 0) return state;
        const nextTabs = current.tabs.filter((tab) => tab.id !== tabId);
        const nextActiveId =
          current.activeTabId === tabId
            ? (nextTabs[Math.min(idx, nextTabs.length - 1)]?.id ?? '')
            : current.activeTabId;
        return {
          workbenchBySession: {
            ...state.workbenchBySession,
            [sessionKey]: { ...current, tabs: nextTabs, activeTabId: nextActiveId },
          },
        };
      });
    },

    setActiveWorkbenchTab: (sessionKey, tabId) => {
      if (!sessionKey) return;
      set((state) => {
        const current = state.workbenchBySession[sessionKey] ?? DEFAULT_SESSION_WORKBENCH_STATE;
        if (tabId !== CONTEXT_TAB_ID && !current.tabs.some((tab) => tab.id === tabId)) return state;
        return {
          workbenchBySession: {
            ...state.workbenchBySession,
            [sessionKey]: { ...current, open: true, activeTabId: tabId },
          },
        };
      });
    },

    setWorkbenchOpen: (sessionKey, open) => {
      if (!sessionKey) return;
      set((state) => {
        const current = state.workbenchBySession[sessionKey] ?? DEFAULT_SESSION_WORKBENCH_STATE;
        if (!open) {
          return {
            workbenchBySession: {
              ...state.workbenchBySession,
              [sessionKey]: { ...current, open: false },
            },
          };
        }
        const activeTabId =
          current.activeTabId === '' ||
          current.activeTabId === CONTEXT_TAB_ID ||
          current.tabs.some((tab) => tab.id === current.activeTabId)
            ? current.activeTabId
            : '';
        return {
          workbenchBySession: {
            ...state.workbenchBySession,
            [sessionKey]: { ...current, open: true, activeTabId },
          },
        };
      });
    },

    setWorkbenchWidthRatio: (sessionKey, ratio, containerWidth) => {
      if (!sessionKey) return;
      set((state) => {
        const current = state.workbenchBySession[sessionKey] ?? DEFAULT_SESSION_WORKBENCH_STATE;
        return {
          workbenchBySession: {
            ...state.workbenchBySession,
            [sessionKey]: {
              ...current,
              widthRatio: clampWorkbenchRatio(ratio, containerWidth),
            },
          },
        };
      });
    },

    toggleWorkbench: (sessionKey) => {
      if (!sessionKey) return;
      const current = get().workbenchBySession[sessionKey] ?? DEFAULT_SESSION_WORKBENCH_STATE;
      get().setWorkbenchOpen(sessionKey, !current.open);
    },

    activateTabByIndex: (sessionKey, index) => {
      if (!sessionKey || index < 0 || index >= WORKBENCH_TAB_ORDER.length) return;
      const state = get();
      const targetKind = WORKBENCH_TAB_ORDER[index]!;
      if (targetKind === 'context') {
        state.setActiveWorkbenchTab(sessionKey, CONTEXT_TAB_ID);
        return;
      }
      state.openWorkbenchTab(sessionKey, { kind: targetKind });
    },

    openWorkbenchDocument: (sessionKey, input) => {
      if (!sessionKey) return;
      set((state) => {
        const current = state.workbenchBySession[sessionKey] ?? DEFAULT_SESSION_WORKBENCH_STATE;
        return {
          workbenchBySession: {
            ...state.workbenchBySession,
            [sessionKey]: applyOpenDocument(current, buildDocument(input)),
          },
        };
      });
    },

    closeWorkbenchDocument: (sessionKey, documentId) => {
      if (!sessionKey) return;
      set((state) => {
        const current = state.workbenchBySession[sessionKey];
        if (!current) return state;
        const idx = current.documents.findIndex((item) => item.id === documentId);
        if (idx < 0) return state;
        const documents = current.documents.filter((item) => item.id !== documentId);
        const activeDocumentId =
          current.activeDocumentId === documentId
            ? (documents[Math.min(idx, documents.length - 1)]?.id ?? '')
            : current.activeDocumentId;
        return {
          workbenchBySession: {
            ...state.workbenchBySession,
            [sessionKey]: { ...current, documents, activeDocumentId },
          },
        };
      });
    },

    activateWorkbenchDocument: (sessionKey, documentId) => {
      if (!sessionKey) return;
      set((state) => {
        const current = state.workbenchBySession[sessionKey];
        if (!current || !current.documents.some((item) => item.id === documentId)) return state;
        const filesTab = current.tabs.find((tab) => tab.kind === 'files');
        if (!filesTab) return state;
        return {
          workbenchBySession: {
            ...state.workbenchBySession,
            [sessionKey]: {
              ...current,
              open: true,
              activeTabId: filesTab.id,
              activeDocumentId: documentId,
            },
          },
        };
      });
    },

    clearSessionWorkbench: (sessionKey) => {
      if (!sessionKey) return;
      set((state) => {
        if (!(sessionKey in state.workbenchBySession)) return state;
        const next = { ...state.workbenchBySession };
        delete next[sessionKey];
        return { workbenchBySession: next };
      });
    },

    closeTopmostLayerOnEscape: (context) => {
      const state = get();
      if (state.commandPaletteOpen) {
        set({ commandPaletteOpen: false });
        return true;
      }
      if (state.narrowRailDrawerOpen) {
        set({ narrowRailDrawerOpen: false });
        return true;
      }
      const isNarrow = context?.viewportWidth !== undefined && context.viewportWidth < 1024;
      const sessionKey = context?.sessionKey;
      if (isNarrow && sessionKey && state.workbenchBySession[sessionKey]?.open) {
        state.setWorkbenchOpen(sessionKey, false);
        return true;
      }
      if (
        state.activeSurface === 'settings' ||
        state.activeSurface === 'insights' ||
        state.activeSurface === 'automations'
      ) {
        set({ activeSurface: 'workspace' });
        return true;
      }
      return false;
    },
  }));
}

/** 渲染进程默认单例 `ShellStore` Hook。 */
export const useShellStore = createShellStore();
