/**
 * @fileoverview Electron Main 进程内嵌 CDP 浏览器 IPC 注册与多窗口生命周期管理器。
 *
 * 前置约束：
 * - 所有 IPC 入参均经 Zod 严格校验，且仅受理来自受管 `BrowserWindow` 的调用；
 * - 窗口关闭时自动销毁对应 `CdpSessionBridge`，绝不遗留孤儿 `WebContentsView` 或 CDP 会话。
 */

import { BrowserWindow, type IpcMainInvokeEvent, ipcMain } from 'electron';
import { z } from 'zod';
import { BROWSER_IPC, type BrowserStateSnapshot } from '../../shared/cdp-browser.js';
import { browserBoundsSchema, browserViewportSchema } from '../../shared/v0118-contracts.js';
import type { BlockedNavigationInfo } from './cdp-security-guard.js';
import { CdpSessionBridge } from './cdp-session-bridge.js';

const openParamsSchema = z
  .object({
    url: z.string().min(1).max(2048),
    bounds: browserBoundsSchema.optional(),
  })
  .strict();

const navigateParamsSchema = z
  .object({
    url: z.string().min(1).max(2048),
  })
  .strict();

/** Main 进程浏览器审计回调（供 `MainLogger` 写入 `desktop.browser` 结构化日志）。 */
export interface BrowserManagerLogger {
  onBlocked?(info: BlockedNavigationInfo): void;
  onAction?(action: string, ok: boolean): void;
}

const CLOSED_STATE: BrowserStateSnapshot = {
  open: false,
  url: '',
  title: '',
  loading: false,
  canGoBack: false,
  canGoForward: false,
  viewport: 'responsive',
  errorCount: 0,
  warningCount: 0,
  networkErrorCount: 0,
};

/** 便捷挂载入口：接入主进程结构化日志记录器并注册全部内嵌 CDP 浏览器 IPC。 */
export function installCdpBrowser(
  recordEvent: (input: {
    readonly level: 'info' | 'warn';
    readonly event: string;
    readonly fields: Record<string, string | boolean>;
  }) => void,
  hostOrigin?: string,
): () => void {
  return registerCdpBrowserManager({
    hostOrigin,
    logger: {
      onBlocked: (info) =>
        recordEvent({
          level: 'warn',
          event: 'browser.navigation_blocked',
          fields: { scheme: info.scheme, status: info.source },
        }),
      onAction: (browserAction, ok) =>
        recordEvent({
          level: 'info',
          event: 'browser.action_executed',
          fields: { browserAction, ok },
        }),
    },
  });
}

/**
 * 在 Electron Main 注册全部 `kapibala:browser:*` IPC 处理器并返回销毁清理函数。
 */
export function registerCdpBrowserManager(options?: {
  readonly hostOrigin?: string;
  readonly logger?: BrowserManagerLogger;
}): () => void {
  const bridges = new Map<number, CdpSessionBridge>();

  const getOrCreateBridge = (event: IpcMainInvokeEvent): CdpSessionBridge | null => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return null;
    let bridge = bridges.get(win.id);
    if (!bridge) {
      bridge = new CdpSessionBridge({
        window: win,
        hostOrigin: options?.hostOrigin,
        onStateChanged: (state) => {
          if (!win.isDestroyed()) {
            win.webContents.send(BROWSER_IPC.stateChanged, state);
          }
        },
        onDiagnosticsChanged: (diagnostics) => {
          if (!win.isDestroyed()) {
            win.webContents.send(BROWSER_IPC.diagnosticsChanged, diagnostics);
          }
        },
        onBlocked: (info) => options?.logger?.onBlocked?.(info),
      });
      bridges.set(win.id, bridge);
      win.once('closed', () => {
        const owned = bridges.get(win.id);
        bridges.delete(win.id);
        owned?.close();
      });
    }
    return bridge;
  };

  const getExistingBridge = (event: IpcMainInvokeEvent): CdpSessionBridge | null => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return null;
    return bridges.get(win.id) ?? null;
  };

  ipcMain.handle(BROWSER_IPC.open, async (event, rawParams) => {
    const params = openParamsSchema.parse(rawParams);
    const bridge = getOrCreateBridge(event);
    if (!bridge) return CLOSED_STATE;
    const state = await bridge.open(params.url, params.bounds);
    options?.logger?.onAction?.('open', !state.blockedReason);
    return state;
  });

  ipcMain.handle(BROWSER_IPC.navigate, async (event, rawParams) => {
    const params = navigateParamsSchema.parse(rawParams);
    const bridge = getOrCreateBridge(event);
    if (!bridge) return CLOSED_STATE;
    const state = await bridge.navigate(params.url);
    options?.logger?.onAction?.('navigate', !state.blockedReason);
    return state;
  });

  ipcMain.handle(BROWSER_IPC.reload, async (event) => {
    const bridge = getExistingBridge(event);
    return bridge ? bridge.reload() : CLOSED_STATE;
  });

  ipcMain.handle(BROWSER_IPC.goBack, async (event) => {
    const bridge = getExistingBridge(event);
    return bridge ? bridge.goBack() : CLOSED_STATE;
  });

  ipcMain.handle(BROWSER_IPC.goForward, async (event) => {
    const bridge = getExistingBridge(event);
    return bridge ? bridge.goForward() : CLOSED_STATE;
  });

  ipcMain.handle(BROWSER_IPC.setBounds, (event, rawBounds) => {
    const bounds = browserBoundsSchema.parse(rawBounds);
    getExistingBridge(event)?.setBounds(bounds);
  });

  ipcMain.handle(BROWSER_IPC.setViewport, async (event, rawViewport) => {
    const viewport = browserViewportSchema.parse(rawViewport);
    const bridge = getExistingBridge(event);
    return bridge ? bridge.setViewport(viewport) : CLOSED_STATE;
  });

  ipcMain.handle(BROWSER_IPC.captureScreenshot, async (event) => {
    const bridge = getExistingBridge(event);
    const res = bridge ? await bridge.captureScreenshot() : null;
    options?.logger?.onAction?.('screenshot', Boolean(res));
    return res;
  });

  ipcMain.handle(BROWSER_IPC.pickElement, async (event) => {
    const bridge = getExistingBridge(event);
    return bridge ? bridge.pickElement() : null;
  });

  ipcMain.handle(BROWSER_IPC.cancelPickElement, async (event) => {
    const bridge = getExistingBridge(event);
    await bridge?.cancelPickElement();
  });

  ipcMain.handle(BROWSER_IPC.getState, (event) => {
    const bridge = getExistingBridge(event);
    return bridge ? bridge.getState() : CLOSED_STATE;
  });

  ipcMain.handle(BROWSER_IPC.getDiagnostics, (event) => {
    const bridge = getExistingBridge(event);
    return bridge ? bridge.getDiagnostics() : { console: [], network: [] };
  });

  ipcMain.handle(BROWSER_IPC.clearDiagnostics, (event) => {
    getExistingBridge(event)?.clearDiagnostics();
  });

  ipcMain.handle(BROWSER_IPC.close, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    const bridge = bridges.get(win.id);
    bridges.delete(win.id);
    bridge?.close();
  });

  return () => {
    for (const channel of [
      BROWSER_IPC.open,
      BROWSER_IPC.navigate,
      BROWSER_IPC.reload,
      BROWSER_IPC.goBack,
      BROWSER_IPC.goForward,
      BROWSER_IPC.setBounds,
      BROWSER_IPC.setViewport,
      BROWSER_IPC.captureScreenshot,
      BROWSER_IPC.pickElement,
      BROWSER_IPC.cancelPickElement,
      BROWSER_IPC.getState,
      BROWSER_IPC.getDiagnostics,
      BROWSER_IPC.clearDiagnostics,
      BROWSER_IPC.close,
    ]) {
      ipcMain.removeHandler(channel);
    }
    for (const bridge of bridges.values()) {
      bridge.close();
    }
    bridges.clear();
  };
}
