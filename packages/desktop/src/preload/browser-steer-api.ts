/**
 * @fileoverview v0.1.18 预加载桥接模块（GTD 持久化、Steer、Auto-Review 与内嵌 CDP 浏览器）。
 *
 * 设计取舍：
 * - `gtd` / `steer` / `autoReview` 经受控 Host RPC 调用；
 * - `browser` 经 Electron Main `ipcRenderer.invoke` 直连主进程 `WebContentsView` + CDP 管理器，
 *   所有参数与返回值经主进程边界校验，绝不向渲染层暴露原生 `WebContents` 或 `ipcRenderer`。
 */

import { ipcRenderer } from 'electron';
import {
  BROWSER_IPC,
  type BrowserBounds,
  type BrowserDiagnosticsSnapshot,
  type BrowserStateSnapshot,
  type BrowserViewportPreset,
} from '../shared/cdp-browser.js';
import type { Method, Output, Params } from '../shared/contracts.js';
import type { V0118DesktopApiExtension } from '../shared/contracts/browser-steer.js';
import type { PickedPreviewElement } from '../shared/preview-picker.js';

type RpcCaller = <M extends Method>(method: M, params: Params<M>) => Promise<Output<M>>;

export { BROWSER_IPC };

/** 构造 v0.1.18 预加载扩展 API 集合。 */
export function createV0118PreloadApi(call: RpcCaller): V0118DesktopApiExtension {
  return {
    gtd: {
      getState: () => call('gtd.getState', {}),
      patch: (params) => call('gtd.patch', params),
    },
    split: {
      read: (p) => call('split.read', p),
      release: (subscriptionId) => call('split.release', { subscriptionId }),
    },
    steer: {
      send: (params) => call('run.steer', params),
    },
    autoReview: {
      getConfig: () => call('settings.getAutoReview', {}),
      setConfig: (params) => call('settings.setAutoReview', params),
    },
    browser: {
      open: (params: { readonly url: string; readonly bounds?: BrowserBounds }) =>
        ipcRenderer.invoke(BROWSER_IPC.open, params) as Promise<BrowserStateSnapshot>,
      navigate: (params: { readonly url: string }) =>
        ipcRenderer.invoke(BROWSER_IPC.navigate, params) as Promise<BrowserStateSnapshot>,
      reload: () => ipcRenderer.invoke(BROWSER_IPC.reload) as Promise<BrowserStateSnapshot>,
      goBack: () => ipcRenderer.invoke(BROWSER_IPC.goBack) as Promise<BrowserStateSnapshot>,
      goForward: () => ipcRenderer.invoke(BROWSER_IPC.goForward) as Promise<BrowserStateSnapshot>,
      setBounds: (bounds: BrowserBounds) =>
        ipcRenderer.invoke(BROWSER_IPC.setBounds, bounds) as Promise<void>,
      setViewport: (viewport: BrowserViewportPreset) =>
        ipcRenderer.invoke(BROWSER_IPC.setViewport, viewport) as Promise<BrowserStateSnapshot>,
      captureScreenshot: () =>
        ipcRenderer.invoke(BROWSER_IPC.captureScreenshot) as Promise<{
          readonly dataUrl: string;
          readonly width: number;
          readonly height: number;
        } | null>,
      pickElement: () =>
        ipcRenderer.invoke(BROWSER_IPC.pickElement) as Promise<PickedPreviewElement | null>,
      cancelPickElement: () => ipcRenderer.invoke(BROWSER_IPC.cancelPickElement) as Promise<void>,
      getState: () => ipcRenderer.invoke(BROWSER_IPC.getState) as Promise<BrowserStateSnapshot>,
      getDiagnostics: () =>
        ipcRenderer.invoke(BROWSER_IPC.getDiagnostics) as Promise<BrowserDiagnosticsSnapshot>,
      clearDiagnostics: () => ipcRenderer.invoke(BROWSER_IPC.clearDiagnostics) as Promise<void>,
      close: () => ipcRenderer.invoke(BROWSER_IPC.close) as Promise<void>,
      onStateChanged: (listener) => {
        const wrapped = (_event: Electron.IpcRendererEvent, state: BrowserStateSnapshot) => {
          listener(state);
        };
        ipcRenderer.on(BROWSER_IPC.stateChanged, wrapped);
        return () => {
          ipcRenderer.off(BROWSER_IPC.stateChanged, wrapped);
        };
      },
      onDiagnosticsChanged: (listener) => {
        const wrapped = (
          _event: Electron.IpcRendererEvent,
          diagnostics: BrowserDiagnosticsSnapshot,
        ) => {
          listener(diagnostics);
        };
        ipcRenderer.on(BROWSER_IPC.diagnosticsChanged, wrapped);
        return () => {
          ipcRenderer.off(BROWSER_IPC.diagnosticsChanged, wrapped);
        };
      },
    },
  };
}
