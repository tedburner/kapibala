import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BrowserWindow,
  type BrowserWindowConstructorOptions,
  app,
  dialog,
  nativeImage,
  nativeTheme,
} from 'electron';
import { APP_ORIGIN, LOCAL_WS_PATH } from '../shared/daemon-protocol.js';
import type { ResolvedDesktopLocale } from '../shared/i18n/index.js';
import { isAllowedLoopbackSubframeUrl } from '../shared/preview-url.js';
import { PREVIEW_SCHEME } from '../shared/preview.js';
import { appEntryUrl, installAppProtocol } from './app-protocol.js';
import type { MainFallbackLogInput } from './main-logger.js';
import { TicketSlotRegistry, registerWindowSessionPolicy } from './session-policy.js';
import { isAllowedRemoteImageUrl, normalizeMainFrameUrl, normalizeUrl } from './url.js';
import { ensureWindowsBrandIco } from './win-icon.js';
import {
  type DisplayMode,
  WINDOW_SURFACES,
  resolveWindowChromeOptions,
  titleBarOverlayOptions,
} from './window-chrome.js';

/** 当前系统亮暗模式；窗口底色、标题栏覆盖层与首帧查询参数都以它为准。 */
export function currentDisplayMode(): DisplayMode {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

/** 把窗口底色与 Windows 标题栏覆盖层同步到当前亮暗模式；已销毁的窗口直接跳过。 */
export function syncWindowTheme(target: BrowserWindow | undefined): void {
  if (!target || target.isDestroyed()) return;
  const mode = currentDisplayMode();
  target.setBackgroundColor(WINDOW_SURFACES[mode]);
  if (process.platform === 'win32') {
    target.setTitleBarOverlay(titleBarOverlayOptions(mode));
  }
}

/** 主进程产物与应用图标的定位信息；由入口在模块加载时解析一次后传入。 */
export interface AppWindowAssets {
  /** 主进程产物目录，preload 与渲染页面都相对它定位。 */
  readonly directory: string;
  /** 打包态渲染入口文件。 */
  readonly rendererFile: string;
  /** 开发态渲染开发服务器地址；打包态为 undefined。 */
  readonly developmentURL: string | undefined;
  /** 品牌图标路径（窗口图标与托盘共用）。 */
  readonly brandIconFile: string;
  /** Windows 任务栏与开始菜单使用的独立 AppUserModelID。 */
  readonly windowsAppId: string;
}

/**
 * 窗口创建需要回读或回调入口的宿主能力。
 * 设计取舍：窗口只通过这组回调触碰控制通道与退出流程，自身不持有 RPC 端点或生命周期状态。
 */
export interface AppWindowHost {
  /** 隔离测试的后台模式：窗口不进入前台，渲染节流也随之关闭。 */
  readonly backgroundTest: boolean;
  /** 创建时读取的窗口初始尺寸与主题来源；尺寸单位为 DIP。 */
  readWindowPreferences(): {
    readonly width: number;
    readonly height: number;
    readonly theme: 'light' | 'dark' | 'system';
  };
  /** 窗口尺寸变化落盘；调用方负责节流以外的持久化细节。 */
  saveWindowBounds(width: number, height: number): void;
  isQuitting(): boolean;
  /** 当前平台是否有托盘入口；Windows 上决定关窗是隐藏还是退出确认。 */
  hasTray(): boolean;
  requestQuit(): Promise<void>;
  resolveLocale(): ResolvedDesktopLocale;
  recordMainEvent(entry: MainFallbackLogInput): void;
  /** 渲染进程异常退出；由入口关闭对应控制通道。 */
  onRendererGone(): void;
  /** 主框架发生真实跨页导航；由入口关闭对应控制通道。 */
  onMainFrameNavigated(): void;
  /** 两步同步注票槽位仓库（可选；接入 Local Daemon 回环 WS 鉴权时传入）。 */
  readonly ticketSlots?: TicketSlotRegistry;
  readonly revokeWindow?: (id: number) => void;
  /** 返回当前 Local Daemon 回环端点（如 `ws://127.0.0.1:43210`）。 */
  readonly loopbackEndpoint?: () => string | null;
  /** 窗口已销毁；由入口注销它登记的状态。 */
  onWindowClosed(win: BrowserWindow): void;
  /** 把窗口带到用户面前；后台测试模式下由入口决定不显示。 */
  reveal(target: BrowserWindow): void;
}

/** 窗口种类的差异化配置；缺省为主窗口。 */
export interface AppWindowVariant {
  /** preload 产物绝对路径；远程窗口必须使用不暴露本机控制端口的专用 preload。 */
  readonly preload: string;
  /** 追加到入口 URL 的查询参数，用于让渲染层以对应模式启动。 */
  readonly query?: Readonly<Record<string, string>>;
  /** 窗口初始标题。 */
  readonly title?: string;
  /**
   * 是否为可独立关闭的次级窗口。
   * 设计取舍：主窗口关闭是「隐藏到托盘」，远程窗口关闭必须真正释放连接与订阅；
   *   这个差异只能由窗口种类声明，不能靠渲染层自觉。
   */
  readonly detached?: boolean;
}

/** 已创建窗口及其规范化后的预期入口 URL；入口 URL 是 IPC 来源校验的唯一依据。 */
export interface CreatedAppWindow {
  readonly win: BrowserWindow;
  readonly expectedURL: string;
}

/**
 * 创建一个受控的应用窗口并装配全部安全守卫。
 * 前置约束：调用方在 `ready` 之后调用；主窗口与远程窗口共用同一套沙箱、权限与请求拦截策略。
 * 失败边界：子帧非受控导航、非白名单请求与除剪贴板写入外的权限请求一律拒绝，不提供放宽参数。
 * 设计取舍：守卫集中在本文件，新增窗口种类只能通过 variant 改 preload 与入口参数，不能改写安全策略。
 */
export function createAppWindow(
  assets: AppWindowAssets,
  host: AppWindowHost,
  variant?: AppWindowVariant,
): CreatedAppWindow {
  const preferences = host.readWindowPreferences();
  nativeTheme.themeSource = preferences.theme;
  const windowsIconFile =
    process.platform === 'win32'
      ? ensureWindowsBrandIco(assets.brandIconFile, app.getPath('userData'), (file) =>
          nativeImage.createFromPath(file),
        )
      : undefined;
  const mode = currentDisplayMode();
  const chrome = resolveWindowChromeOptions(process.platform, mode);
  const win = new BrowserWindow({
    title: variant?.title ?? 'Kapibala',
    icon: windowsIconFile ?? assets.brandIconFile,
    width: preferences.width,
    height: preferences.height,
    minWidth: 800,
    minHeight: 600,
    show: false,
    backgroundColor: WINDOW_SURFACES[mode],
    ...chrome.browserWindow,
    webPreferences: {
      ...(variant?.detached ? { partition: `remote-${randomUUID()}` } : {}),
      preload: variant?.preload ?? path.join(assets.directory, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: !host.backgroundTest,
      additionalArguments: [`--kpbl-mode=${mode}`],
    },
  } satisfies BrowserWindowConstructorOptions);
  if (chrome.hideMenuBar) win.setMenuBarVisibility(false);
  if (process.platform === 'win32' && windowsIconFile) {
    // 显式为 HWND 写入独立 AppUserModelID 与多分辨率 .ico RelaunchIconResource，
    // 否则 Windows 10/11 任务栏在开发态会沿用 electron.exe 内嵌的黑色原子图标。
    win.setAppDetails({
      appId: assets.windowsAppId,
      appIconPath: windowsIconFile,
      appIconIndex: 0,
      relaunchDisplayName: 'Kapibala',
    });
    win.setIcon(windowsIconFile);
  }
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  // 子帧导航与 302 重定向守卫：严禁沙箱子帧跳转到主渲染开发端口或非受控外部地址。
  win.webContents.on('will-frame-navigate', (details) => {
    if (!details.isMainFrame) {
      const allowedSubframeNav =
        details.url.startsWith(`${PREVIEW_SCHEME}:`) ||
        isAllowedLoopbackSubframeUrl(details.url, {
          hostOrigin: assets.developmentURL,
          blockedOrigins: [host.loopbackEndpoint?.()],
        });
      if (!allowedSubframeNav) {
        details.preventDefault();
      }
    }
  });
  let expectedURL = '';
  let navGen = 0;
  const rendererDir = path.resolve(assets.directory, '../renderer');
  installAppProtocol(rendererDir, win.webContents.session);
  // 复制使用标准剪贴板写接口；只放行当前主页面，拒绝读取与所有其它浏览器权限。
  win.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(
      contents === win.webContents &&
        permission === 'clipboard-sanitized-write' &&
        details.isMainFrame &&
        normalizeMainFrameUrl(details.requestingUrl) === expectedURL &&
        normalizeMainFrameUrl(contents.mainFrame.url) === expectedURL,
    ),
  );
  win.webContents.session.setPermissionCheckHandler(
    (contents, permission, _origin, details) =>
      contents === win.webContents &&
      permission === 'clipboard-sanitized-write' &&
      details.isMainFrame &&
      normalizeMainFrameUrl(details.requestingUrl ?? '') === expectedURL &&
      normalizeMainFrameUrl(contents.mainFrame.url) === expectedURL,
  );
  const ticketSlots = host.ticketSlots ?? new TicketSlotRegistry();
  const unregisterSessionPolicy = registerWindowSessionPolicy(
    win.webContents.session,
    {
      webContentsId: win.webContents.id,
      getMainFrameUrl: () => normalizeMainFrameUrl(win.webContents.mainFrame.url),
      getNavGen: () => navGen,
      isMainFrame: (details) =>
        details.resourceType !== 'subFrame' &&
        (details.resourceType === 'mainFrame' || details.frame === win.webContents.mainFrame),
      loopbackEndpoint: host.loopbackEndpoint,
      allowRequest: (details) => {
        const url = normalizeUrl(details.url);
        const isSubFrameNavigation = details.resourceType === 'subFrame';
        const isMainFrameRequest =
          !isSubFrameNavigation &&
          (details.resourceType === 'mainFrame' || details.frame === win.webContents.mainFrame);
        const allowedAppScheme = isMainFrameRequest && url.startsWith(`${APP_ORIGIN}/`);
        const allowedFile =
          isMainFrameRequest &&
          url.startsWith(normalizeUrl(pathToFileURL(rendererDir + path.sep).href));
        let allowedDevelopment = false;
        if (assets.developmentURL && isMainFrameRequest) {
          try {
            const devOrigin = new URL(assets.developmentURL).origin;
            const devWsOrigin = new URL(assets.developmentURL.replace('http:', 'ws:')).origin;
            const targetOrigin = new URL(url).origin;
            allowedDevelopment = targetOrigin === devOrigin || targetOrigin === devWsOrigin;
          } catch {
            allowedDevelopment = false;
          }
        }
        const endpoint = host.loopbackEndpoint?.();
        const allowedLocalDaemonWs =
          Boolean(endpoint) &&
          isMainFrameRequest &&
          details.resourceType === 'webSocket' &&
          details.url === `${endpoint}${LOCAL_WS_PATH}`;
        // 预览文档走独立协议；不在白名单里会被这里统一取消，表现为 iframe 空白。
        const allowedPreview = url.startsWith(`${PREVIEW_SCHEME}:`);
        // 工作台本地开发服务预览：仅允许非主帧（沙箱子帧 iframe 及其内部 HMR）访问非宿主端口且非 Local Daemon 端口的本机回环开发端口。
        const allowedLoopbackPreview =
          !isMainFrameRequest &&
          isAllowedLoopbackSubframeUrl(details.url, {
            hostOrigin: assets.developmentURL,
            blockedOrigins: [endpoint],
          });
        // 消息正文里的远程图片是唯一放行的外部子资源：只认 image 类型与公网 http(s)，
        // 阻断本机回环、云元数据与内网段以防 SSRF，脚本/样式/字体等请求继续被取消。
        const allowedRemoteImage = details.resourceType === 'image' && isAllowedRemoteImageUrl(url);
        // `data:` 仅对图片与字体放行，纵深防御避免子帧或脚本借 `data:` 绕过外链约束。
        const allowedDataUrl =
          url.startsWith('data:') &&
          (details.resourceType === 'image' || details.resourceType === 'font');
        return (
          allowedAppScheme ||
          allowedFile ||
          allowedDevelopment ||
          allowedLocalDaemonWs ||
          allowedPreview ||
          allowedLoopbackPreview ||
          allowedRemoteImage ||
          url.startsWith('devtools://') ||
          allowedDataUrl
        );
      },
    },
    ticketSlots,
  );
  const windowId = win.webContents.id;
  const revoke = () => {
    ticketSlots.revoke(windowId);
    host.revokeWindow?.(windowId);
  };
  win.webContents.once('destroyed', revoke);
  win.webContents.on('render-process-gone', (_event, details) => {
    revoke();
    host.recordMainEvent({
      level: 'error',
      event: 'main.renderer_gone',
      fields: {
        reason: details.reason,
        exitCode: details.exitCode,
      },
    });
    if (!variant?.detached) host.onRendererGone();
  });
  win.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    // 页内锚点跳转（inPlace = true）不改变物理文档与安全上下文，只有真实跨页导航才递增导航代际并撤销旧票。
    if (mainFrame && !inPlace) {
      navGen += 1;
      revoke();
    }
    if (variant?.detached) return;
    if (mainFrame && !inPlace) host.onMainFrameNavigated();
  });
  win.on('ready-to-show', () => host.reveal(win));
  win.on('close', (event) => {
    if (host.isQuitting()) return;
    event.preventDefault();
    // 次级窗口（远程访问）关闭即注销：连接、订阅与端口都由主进程按窗口销毁回收。
    if (variant?.detached) {
      win.destroy();
      return;
    }
    // Linux 无法仅凭 Tray 对象确认桌面确实展示入口，关窗保留原生退出确认。
    if (process.platform === 'darwin' || (process.platform === 'win32' && host.hasTray())) {
      win.hide();
    } else {
      const isEn = host.resolveLocale() === 'en';
      void dialog
        .showMessageBox(win, {
          type: 'question',
          message: isEn
            ? 'Running tasks will be stopped and cleaned up before quitting'
            : '退出前将停止任务并等待清理',
          buttons: isEn ? ['Cancel', 'Stop and Quit'] : ['取消', '停止并退出'],
          defaultId: 0,
          cancelId: 0,
        })
        .then((answer) => {
          if (answer.response === 1) void host.requestQuit().catch(() => {});
        });
    }
  });
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  win.on('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const [width, height] = win.getSize();
      host.saveWindowBounds(width, height);
    }, 150);
  });
  win.on('closed', () => {
    clearTimeout(resizeTimer);
    unregisterSessionPolicy();
    host.onWindowClosed(win);
  });
  const query: Record<string, string> = { mode: currentDisplayMode() };
  for (const [key, value] of Object.entries(variant?.query ?? {})) query[key] = value;
  const initial = new URL(assets.developmentURL ?? appEntryUrl());
  for (const [key, value] of Object.entries(query)) initial.searchParams.set(key, value);
  expectedURL = normalizeUrl(initial.href);
  void win.loadURL(expectedURL);
  return { win, expectedURL };
}
