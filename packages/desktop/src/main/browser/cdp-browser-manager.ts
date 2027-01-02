/**
 * @fileoverview Electron Main 进程内嵌 CDP 浏览器 IPC 注册与多窗口生命周期管理器。
 *
 * 前置约束：
 * - 所有 IPC 入参均经 Zod 严格校验，且仅受理来自受管 `BrowserWindow` 的调用；
 * - 窗口关闭时自动销毁对应 `CdpSessionBridge`，绝不遗留孤儿 `WebContentsView` 或 CDP 会话。
 */

import { BrowserWindow, type IpcMainInvokeEvent, ipcMain } from 'electron';
import { z } from 'zod';
import { guardBrowserNavigationUrl, redactBrowserText } from '../../shared/cdp-browser.js';
import { BROWSER_IPC, type BrowserStateSnapshot } from '../../shared/cdp-browser.js';
import type { Method, Output, Params } from '../../shared/contracts.js';
import { V0118_PARAM_SCHEMAS } from '../../shared/contracts/browser-steer.js';
import {
  browserBoundsSchema,
  browserViewportSchema,
} from '../../shared/contracts/browser-steer.js';
import type { BlockedNavigationInfo } from './cdp-security-guard.js';
import { CdpSessionBridge } from './cdp-session-bridge.js';

const openParamsSchema = z
  .object({
    url: z.string().min(1).max(2048),
    bounds: browserBoundsSchema.optional(),
    sessionKey: z.string().max(512).optional(),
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

interface BrowserContext {
  daemon?: () => string | null;
  trusted?: () => BrowserWindow | undefined;
  bind?: (p: Params<'browser.bind'>) => void;
}
const documents = new Map<string, CdpSessionBridge>();

/** 反向 RPC 只接受主进程发出的文档令牌，避免失效工具快照操作新页面。 */
export async function executeBrowserRequest(
  method: Method,
  raw: unknown,
): Promise<Output<'browser.execute'>> {
  if (method !== 'browser.execute') throw new Error('FORBIDDEN');
  const { owner, action } = V0118_PARAM_SCHEMAS['browser.execute'].parse(raw);
  const bridge = documents.get(owner);
  if (!bridge || !bridge.available()) throw new Error('BROWSER_UNAVAILABLE');
  if (action.kind === 'diagnostics') {
    const { console, network } = bridge.getDiagnostics();
    return { diagnostics: { console: console.slice(-50), network: network.slice(-50) } };
  }
  if (action.kind === 'screenshot') {
    const shot = await bridge.captureScreenshot();
    if (shot && shot.dataUrl.length > 960000) throw new Error('SCREENSHOT_TOO_LARGE');
    return { shot };
  }
  if (action.kind === 'interact') return { interaction: await bridge.interact(action.input) };
  const state = action.kind === 'navigate' ? await bridge.navigate(action.url) : bridge.getState();
  if (
    !state.open ||
    (action.kind === 'navigate' && state.blockedReason) ||
    !guardBrowserNavigationUrl(state.url).allowed
  )
    throw new Error('BROWSER_UNAVAILABLE');
  return {
    state: { ...state, url: redactBrowserText(state.url), title: redactBrowserText(state.title) },
  };
}

/** 便捷挂载入口：接入主进程结构化日志记录器并注册全部内嵌 CDP 浏览器 IPC。 */
export function installCdpBrowser(
  recordEvent: (input: {
    readonly level: 'info' | 'warn';
    readonly event: string;
    readonly fields: Record<string, string | boolean>;
  }) => void,
  hostOrigin?: string,
  context?: BrowserContext,
): () => void {
  return registerCdpBrowserManager({
    ...context,
    hostOrigin,
    logger: {
      onBlocked: (info) =>
        recordEvent({
          level: 'warn',
          event: 'browser.navigation_blocked',
          fields: { scheme: info.scheme, status: info.source, reason: info.reason },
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
export function registerCdpBrowserManager(
  options?: BrowserContext & {
    readonly hostOrigin?: string;
    readonly logger?: BrowserManagerLogger;
  },
): () => void {
  const bridges = new Map<number, CdpSessionBridge>();

  const observed = new WeakSet<BrowserWindow>();
  const trusted = (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (
      !win ||
      win.isDestroyed() ||
      event.senderFrame !== win.webContents.mainFrame ||
      event.sender !== win.webContents ||
      (options?.trusted && options.trusted() !== win)
    )
      throw new Error('FORBIDDEN');
    return win;
  };
  const getOrCreateBridge = (
    event: IpcMainInvokeEvent,
    sessionKey: string,
  ): CdpSessionBridge | null => {
    const win = trusted(event);
    if (!win || win.isDestroyed()) return null;
    bridges.get(win.id)?.close();
    let owner = '';
    const bridge = new CdpSessionBridge({
      daemon: options?.daemon,
      documentChanged: (ready) => {
        if (owner) {
          documents.delete(owner);
          options?.bind?.({ owner, sessionKey, active: false });
          owner = '';
        }
        if (ready && sessionKey.startsWith('native:') && bridges.get(win.id) === bridge) {
          owner = crypto.randomUUID();
          documents.set(owner, bridge);
          options?.bind?.({ owner, sessionKey, active: true });
        }
      },
      window: win,
      hostOrigin: options?.hostOrigin,
      onStateChanged: (state) => {
        if (!win.isDestroyed() && bridges.get(win.id) === bridge) {
          win.webContents.send(BROWSER_IPC.stateChanged, state);
        }
      },
      onDiagnosticsChanged: (diagnostics) => {
        if (!win.isDestroyed() && bridges.get(win.id) === bridge) {
          win.webContents.send(BROWSER_IPC.diagnosticsChanged, diagnostics);
        }
      },
      onBlocked: (info) => options?.logger?.onBlocked?.(info),
    });
    bridges.set(win.id, bridge);
    if (!observed.has(win)) {
      observed.add(win);
      const id = win.id;
      win.webContents.on('did-start-navigation', (_e, _url, inPlace, main) => {
        if (main && !inPlace) {
          bridges.get(id)?.close();
          bridges.delete(id);
        }
      });
      win.once('closed', () => {
        const owned = bridges.get(id);
        bridges.delete(id);
        owned?.close();
      });
    }
    return bridge;
  };

  const getExistingBridge = (event: IpcMainInvokeEvent): CdpSessionBridge | null => {
    const win = trusted(event);
    if (!win || win.isDestroyed()) return null;
    return bridges.get(win.id) ?? null;
  };

  ipcMain.handle(BROWSER_IPC.open, async (event, rawParams) => {
    const params = openParamsSchema.parse(rawParams);
    const bridge = getOrCreateBridge(event, params.sessionKey ?? '');
    if (!bridge) return CLOSED_STATE;
    const state = await bridge.open(params.url, params.bounds);
    options?.logger?.onAction?.('open', !state.blockedReason);
    return state;
  });

  ipcMain.handle(BROWSER_IPC.navigate, async (event, rawParams) => {
    const params = navigateParamsSchema.parse(rawParams);
    const bridge = getExistingBridge(event);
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
    const win = trusted(event);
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
