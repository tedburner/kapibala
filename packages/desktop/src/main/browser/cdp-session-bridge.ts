/**
 * @fileoverview 单窗口受控 Electron `WebContentsView` + 原生 CDP 1.3 会话桥接器。
 *
 * 前置约束：
 * - 强制独立非持久化分区 `kpbl-browser-ephemeral`（不带 `persist:` 前缀），应用退出自动清空；
 * - `nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`、无 preload；
 * - 所有顶层导航、重定向与子资源请求均受 `installBrowserSecurityGuards` 守卫。
 */

import { type BrowserWindow, WebContentsView, session, shell } from 'electron';
import {
  BROWSER_VIEWPORT_DIMENSIONS,
  type BrowserBounds,
  type BrowserConsoleEntry,
  type BrowserDiagnosticsSnapshot,
  type BrowserStateSnapshot,
  type BrowserViewportPreset,
  guardBrowserNavigationUrl,
} from '../../shared/cdp-browser.js';
import {
  type PickedPreviewElement,
  buildCancelPickerScript,
  buildLoopbackOneShotPickerScript,
  sanitizePickedPreviewElement,
} from '../../shared/preview-picker.js';
import { CdpDiagnosticsBuffer } from './cdp-ring-buffer.js';
import { type BlockedNavigationInfo, installBrowserSecurityGuards } from './cdp-security-guard.js';

const CDP_PROTOCOL_VERSION = '1.3';
const EPHEMERAL_PARTITION = 'kpbl-browser-ephemeral';

/** `CdpSessionBridge` 构造回调与安全上下文。 */
export interface CdpSessionBridgeOptions {
  readonly window: BrowserWindow;
  readonly hostOrigin?: string;
  readonly onStateChanged: (state: BrowserStateSnapshot) => void;
  readonly onDiagnosticsChanged: (diagnostics: BrowserDiagnosticsSnapshot) => void;
  readonly onBlocked?: (info: BlockedNavigationInfo) => void;
}

function mapCdpConsoleLevel(type: unknown): BrowserConsoleEntry['level'] {
  if (type === 'error' || type === 'assert') return 'error';
  if (type === 'warning' || type === 'warn') return 'warn';
  if (type === 'info') return 'info';
  if (type === 'debug' || type === 'trace') return 'debug';
  return 'log';
}

function formatCdpRemoteArgs(args: unknown): string {
  if (!Array.isArray(args)) return '';
  return args
    .map((arg) => {
      if (!arg || typeof arg !== 'object') return String(arg ?? '');
      const rec = arg as Record<string, unknown>;
      if (typeof rec.value === 'string') return rec.value;
      if (rec.value !== undefined) return String(rec.value);
      if (typeof rec.description === 'string') return rec.description;
      return typeof rec.type === 'string' ? `[${rec.type}]` : '';
    })
    .filter(Boolean)
    .join(' ');
}

/**
 * 承载单窗口内嵌 CDP 浏览器视图的生命周期、几何同步、CDP 诊断采集与受控操作。
 */
export class CdpSessionBridge {
  private view: WebContentsView | null = null;
  private disposeGuards: (() => void) | null = null;
  private readonly buffer = new CdpDiagnosticsBuffer();
  private viewport: BrowserViewportPreset = 'responsive';
  private lastBounds: BrowserBounds = { x: 0, y: 0, width: 0, height: 0, visible: false };
  private blockedReason: string | undefined;
  private loading = false;
  private cdpAttached = false;

  constructor(private readonly options: CdpSessionBridgeOptions) {}

  /** 打开或导航至指定本机回环 URL，并同步初始几何边界。 */
  async open(url: string, bounds?: BrowserBounds): Promise<BrowserStateSnapshot> {
    if (bounds) this.lastBounds = bounds;
    return this.navigate(url);
  }

  /** 导航至受控本机回环 URL；非法或外站 URL 一律拒绝加载并返回拦截原因。 */
  async navigate(rawUrl: string): Promise<BrowserStateSnapshot> {
    const verdict = guardBrowserNavigationUrl(rawUrl, this.options.hostOrigin);
    if (!verdict.allowed) {
      this.blockedReason = verdict.reason;
      this.options.onBlocked?.({
        reason: verdict.reason,
        scheme: verdict.scheme,
        source: 'navigate',
      });
      const snap = this.getState();
      this.options.onStateChanged(snap);
      return snap;
    }

    this.blockedReason = undefined;
    const view = this.ensureView();
    this.applyBounds(this.lastBounds);
    try {
      await view.webContents.loadURL(verdict.normalizedUrl);
    } catch {
      // 导航被后续跳转取消或本地服务尚未监听时，保持安全状态快照不崩主进程。
    }
    const snap = this.getState();
    this.options.onStateChanged(snap);
    return snap;
  }

  /** 重新加载当前回环页面。 */
  async reload(): Promise<BrowserStateSnapshot> {
    if (this.view && !this.view.webContents.isDestroyed()) {
      this.view.webContents.reload();
    }
    return this.emitState();
  }

  /** 后退一步。 */
  async goBack(): Promise<BrowserStateSnapshot> {
    if (
      this.view &&
      !this.view.webContents.isDestroyed() &&
      this.view.webContents.navigationHistory.canGoBack()
    ) {
      this.view.webContents.navigationHistory.goBack();
    }
    return this.emitState();
  }

  /** 前进一步。 */
  async goForward(): Promise<BrowserStateSnapshot> {
    if (
      this.view &&
      !this.view.webContents.isDestroyed() &&
      this.view.webContents.navigationHistory.canGoForward()
    ) {
      this.view.webContents.navigationHistory.goForward();
    }
    return this.emitState();
  }

  /** 同步渲染层锚点矩形与显隐状态（任何弹层遮罩激活时立即隐藏防穿透）。 */
  setBounds(bounds: BrowserBounds): void {
    this.lastBounds = bounds;
    this.applyBounds(bounds);
  }

  /** 切换响应式视口预设（通过 CDP `Emulation.setDeviceMetricsOverride` 驱动）。 */
  async setViewport(preset: BrowserViewportPreset): Promise<BrowserStateSnapshot> {
    this.viewport = preset;
    if (this.view && !this.view.webContents.isDestroyed() && this.cdpAttached) {
      try {
        if (preset === 'responsive') {
          await this.view.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
        } else {
          const dims = BROWSER_VIEWPORT_DIMENSIONS[preset];
          await this.view.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
            width: dims.width,
            height: dims.height,
            deviceScaleFactor: preset === 'mobile' ? 2 : 1,
            mobile: preset === 'mobile',
          });
        }
      } catch {
        // CDP 尚未就绪或页面切换中时忽略瞬时错误。
      }
    }
    return this.emitState();
  }

  /** 截取当前回环页面可视区 PNG 截图（用于插入多模态草稿或 Agent 视觉验证）。 */
  async captureScreenshot(): Promise<{
    readonly dataUrl: string;
    readonly width: number;
    readonly height: number;
  } | null> {
    if (!this.view || this.view.webContents.isDestroyed()) return null;
    try {
      if (this.cdpAttached) {
        const res = (await this.view.webContents.debugger.sendCommand('Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
        })) as { readonly data?: string };
        if (typeof res?.data === 'string' && res.data.length > 0) {
          const dims =
            this.viewport === 'responsive'
              ? {
                  width: Math.round(this.lastBounds.width),
                  height: Math.round(this.lastBounds.height),
                }
              : BROWSER_VIEWPORT_DIMENSIONS[this.viewport];
          return {
            dataUrl: `data:image/png;base64,${res.data}`,
            width: Math.max(1, dims.width),
            height: Math.max(1, dims.height),
          };
        }
      }
      const image = await this.view.webContents.capturePage();
      const size = image.getSize();
      return {
        dataUrl: image.toDataURL(),
        width: size.width,
        height: size.height,
      };
    } catch {
      return null;
    }
  }

  /** 在当前回环页面启动一次性只读元素拾取，返回脱敏裁剪后的 DOM 摘要。 */
  async pickElement(): Promise<PickedPreviewElement | null> {
    if (!this.view || this.view.webContents.isDestroyed()) return null;
    try {
      const raw = await this.view.webContents.executeJavaScript(
        buildLoopbackOneShotPickerScript(),
        true,
      );
      return sanitizePickedPreviewElement(raw);
    } catch {
      return null;
    }
  }

  /** 主动取消进行中的元素拾取并清理遮罩。 */
  async cancelPickElement(): Promise<void> {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    try {
      await this.view.webContents.executeJavaScript(buildCancelPickerScript(), true);
    } catch {
      // 忽略页面已销毁或导航中的取消异常。
    }
  }

  /** 读取当前浏览器状态快照。 */
  getState(): BrowserStateSnapshot {
    const alive = Boolean(this.view && !this.view.webContents.isDestroyed());
    const counts = this.buffer.counts();
    return {
      open: alive,
      url: alive ? this.view!.webContents.getURL() : '',
      title: alive ? this.view!.webContents.getTitle() : '',
      loading: alive ? this.loading : false,
      canGoBack: alive ? this.view!.webContents.navigationHistory.canGoBack() : false,
      canGoForward: alive ? this.view!.webContents.navigationHistory.canGoForward() : false,
      viewport: this.viewport,
      ...(this.blockedReason ? { blockedReason: this.blockedReason } : {}),
      ...counts,
    };
  }

  /** 读取当前脱敏 Console 与 Network 环形缓冲快照。 */
  getDiagnostics(): BrowserDiagnosticsSnapshot {
    return this.buffer.snapshot();
  }

  /** 清空诊断缓冲并通知渲染层更新角标。 */
  clearDiagnostics(): void {
    this.buffer.clear();
    this.options.onDiagnosticsChanged(this.buffer.snapshot());
    this.emitState();
  }

  /** 关闭并彻底销毁 `WebContentsView`、卸载 CDP 调试器与安全守卫。 */
  close(): void {
    this.disposeGuards?.();
    this.disposeGuards = null;
    if (this.view) {
      const contents = this.view.webContents;
      if (!contents.isDestroyed()) {
        if (this.cdpAttached && contents.debugger.isAttached()) {
          try {
            contents.debugger.detach();
          } catch {
            // 忽略卸载异常。
          }
        }
        if (!this.options.window.isDestroyed()) {
          try {
            this.options.window.contentView.removeChildView(this.view);
          } catch {
            // 忽略窗口关闭期间的移除异常。
          }
        }
        contents.close();
      }
      this.view = null;
    }
    this.cdpAttached = false;
    this.loading = false;
    this.blockedReason = undefined;
    this.emitState();
  }

  private ensureView(): WebContentsView {
    if (this.view && !this.view.webContents.isDestroyed()) return this.view;

    const ephemeralSession = session.fromPartition(EPHEMERAL_PARTITION, { cache: false });
    const view = new WebContentsView({
      webPreferences: {
        session: ephemeralSession,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
      },
    });
    this.options.window.contentView.addChildView(view);
    this.view = view;

    this.disposeGuards = installBrowserSecurityGuards(view.webContents, {
      hostOrigin: this.options.hostOrigin,
      onBlocked: (info) => {
        this.blockedReason = info.reason;
        this.options.onBlocked?.(info);
        this.emitState();
      },
      onNavigateLoopback: (normalizedUrl) => {
        void this.navigate(normalizedUrl);
      },
      onOpenExternal: (externalUrl) => {
        void shell.openExternal(externalUrl).catch(() => {});
      },
    });

    const contents = view.webContents;
    contents.on('did-start-loading', () => {
      this.loading = true;
      this.emitState();
    });
    contents.on('did-stop-loading', () => {
      this.loading = false;
      this.emitState();
    });
    contents.on('did-navigate', () => this.emitState());
    contents.on('did-navigate-in-page', () => this.emitState());
    contents.on('page-title-updated', () => this.emitState());

    this.attachCdp(contents);
    return view;
  }

  private attachCdp(contents: Electron.WebContents): void {
    try {
      contents.debugger.attach(CDP_PROTOCOL_VERSION);
      this.cdpAttached = true;
      contents.debugger.on('detach', () => {
        this.cdpAttached = false;
      });
      contents.debugger.on('message', (_event, method, params) => {
        this.handleCdpEvent(method, params as Record<string, unknown>);
      });
      void contents.debugger.sendCommand('Runtime.enable').catch(() => {});
      void contents.debugger.sendCommand('Log.enable').catch(() => {});
      void contents.debugger.sendCommand('Network.enable').catch(() => {});
      void contents.debugger.sendCommand('Page.enable').catch(() => {});
    } catch {
      this.cdpAttached = false;
    }
  }

  private handleCdpEvent(method: string, params: Record<string, unknown>): void {
    if (method === 'Runtime.consoleAPICalled') {
      const text = formatCdpRemoteArgs(params.args);
      if (!text) return;
      this.buffer.pushConsole({
        level: mapCdpConsoleLevel(params.type),
        text,
      });
      this.emitDiagnosticsAndState();
      return;
    }
    if (method === 'Runtime.exceptionThrown') {
      const details = (params.exceptionDetails ?? {}) as Record<string, unknown>;
      const exception = (details.exception ?? {}) as Record<string, unknown>;
      const text =
        (typeof exception.description === 'string' && exception.description) ||
        (typeof details.text === 'string' && details.text) ||
        'Uncaught Exception';
      this.buffer.pushConsole({
        level: 'error',
        text,
        url: typeof details.url === 'string' ? details.url : undefined,
        lineNumber: typeof details.lineNumber === 'number' ? details.lineNumber + 1 : undefined,
      });
      this.emitDiagnosticsAndState();
      return;
    }
    if (method === 'Log.entryAdded') {
      const entry = (params.entry ?? {}) as Record<string, unknown>;
      if (typeof entry.text !== 'string' || !entry.text) return;
      this.buffer.pushConsole({
        level: mapCdpConsoleLevel(entry.level),
        text: entry.text,
        url: typeof entry.url === 'string' ? entry.url : undefined,
        lineNumber: typeof entry.lineNumber === 'number' ? entry.lineNumber : undefined,
      });
      this.emitDiagnosticsAndState();
      return;
    }
    if (method === 'Network.requestWillBeSent') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const request = (params.request ?? {}) as Record<string, unknown>;
      if (requestId && typeof request.url === 'string') {
        this.buffer.recordRequestStart(
          requestId,
          typeof request.method === 'string' ? request.method : 'GET',
          request.url,
        );
      }
      return;
    }
    if (method === 'Network.responseReceived') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const response = (params.response ?? {}) as Record<string, unknown>;
      if (requestId && typeof response.status === 'number') {
        this.buffer.recordResponse(
          requestId,
          response.status,
          typeof response.statusText === 'string' ? response.statusText : '',
          typeof response.url === 'string' ? response.url : undefined,
        );
        this.emitDiagnosticsAndState();
      }
      return;
    }
    if (method === 'Network.loadingFailed') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      if (requestId) {
        this.buffer.recordFailure(
          requestId,
          typeof params.errorText === 'string' ? params.errorText : 'Network error',
        );
        this.emitDiagnosticsAndState();
      }
    }
  }

  private applyBounds(bounds: BrowserBounds): void {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    if (!bounds.visible || bounds.width < 10 || bounds.height < 10) {
      this.view.setVisible(false);
      this.view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      return;
    }
    this.view.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    });
    this.view.setVisible(true);
  }

  private emitState(): BrowserStateSnapshot {
    const snap = this.getState();
    this.options.onStateChanged(snap);
    return snap;
  }

  private emitDiagnosticsAndState(): void {
    this.options.onDiagnosticsChanged(this.buffer.snapshot());
    this.emitState();
  }
}
