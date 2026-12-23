import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  net,
  type BrowserWindow,
  Notification as ElectronNotification,
  MessageChannelMain,
  type Tray,
  app,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  shell,
} from 'electron';
import {
  type Method,
  type Notification,
  type Output,
  PARAMS,
  ProjectNameSchema,
  type Workspace,
  notificationLane,
} from '../shared/contracts.js';
import { resolveDesktopLocale } from '../shared/i18n/index.js';
import { HTML_PREVIEW_LIMIT } from '../shared/preview.js';
import type { RemoteStatus } from '../shared/remote-contracts.js';
import type { RemoteHostSummary } from '../shared/remote-window.js';
import { RpcEndpoint, safeError } from '../shared/rpc.js';
import { installAppProtocol, registerAppProtocolScheme } from './app-protocol.js';
import {
  type AppWindowHost,
  type AppWindowVariant,
  createAppWindow,
  currentDisplayMode,
  syncWindowTheme,
} from './app-window.js';
import { readBuildInfo, testPaths } from './build-info.js';
import {
  LocalDaemonManager,
  isWindowOnlyCloseReason,
  reconnectErrorCopy,
  shouldAutoReconnectControl,
} from './daemon-manager.js';
import { handleMainV0114AppAction, handlePreviewPickElement } from './external-editor.js';
import { HostGuard } from './guard.js';
import {
  type MainFallbackLogInput,
  appendMainFallbackLog,
  buildDiagnosticBundleFromMainDisk,
  digestMainValue,
  extractMainErrorCode,
  getLogStatsFromMainDisk,
  queryLogsFromMainDisk,
  recordMainControlClosed,
  recordMainEpochConnected,
  sanitizeMainFields,
} from './main-logger.js';
import {
  type AppMenuActions,
  applyTrayMenu,
  createTray,
  setApplicationMenu,
} from './native-menus.js';
import { NativeNotices } from './native-notices.js';
import { type DesktopPersistedState, Preferences } from './preferences.js';
import { PreviewDocuments } from './preview-documents.js';
import {
  isAllowedLocalPreviewPath,
  readImageDataUrl,
  resolveLocalImagePath,
} from './preview-file.js';
import { installPreviewProtocol, previewUrl } from './preview-protocol.js';
import { RemoteGrantStore } from './remote/grants.js';
import { RemoteHostStore } from './remote/hosts.js';
import { loadLocalDeviceFingerprint, loadRemoteIdentity } from './remote/identity.js';
import { registerRemoteIpc } from './remote/ipc.js';
import { RemoteServiceLink } from './remote/service-link.js';
import { RemoteAccessService } from './remote/service.js';
import { parseSharingPatch } from './remote/sharing-patch.js';
import { RemoteWindowManager } from './remote/windows.js';
import { HostSupervisor } from './supervisor.js';
import { checkForDesktopUpdate } from './update-check.js';
import { downloadUpdate, isTrustedReleaseUrl } from './update-download.js';
import { normalizeMainFrameUrl, normalizeUrl } from './url.js';
import { resolveWindowsAppId } from './win-icon.js';

const directory = path.dirname(fileURLToPath(import.meta.url));
app.setName('Kapibala');
// 应用自定义协议与预览协议必须在 ready 前一次性声明特权（Electron 仅允许调用一次 registerSchemesAsPrivileged）。
registerAppProtocolScheme();
const previews = new PreviewDocuments();
let daemonManager: LocalDaemonManager | undefined;
// 离线降级期渲染进程异常上报与在线期保持一致的 20 条/分钟滑动窗口限流，防异常风暴打满磁盘日志。
const offlineClientErrorTimestamps: number[] = [];
const OFFLINE_CLIENT_ERROR_WINDOW_MS = 60_000;
const OFFLINE_CLIENT_ERROR_MAX_PER_WINDOW = 20;
// 品牌图标由构建期从 assets/icon.png 拷到 main 产物同目录（唯一真源仍在 assets/）；
// 开发态 Electron 默认用自身图标，必须在 ready 后显式覆盖 Dock，否则窗口和托盘一眼是「原生 Electron」。
const brandIconFile = path.join(directory, 'icon.png');
function applyBrandIcon(): void {
  if (process.platform !== 'darwin' || !app.dock) return;
  const image = nativeImage.createFromPath(brandIconFile);
  if (!image.isEmpty()) app.dock.setIcon(image);
}
app.whenReady().then(applyBrandIcon, () => {});
const buildInfo = readBuildInfo(app.getAppPath(), app.isPackaged);
const isolated = testPaths(buildInfo, {
  enabled: process.env.KPBL_DESKTOP_E2E,
  home: process.env.KPBL_DESKTOP_HOME,
  userData: process.env.KPBL_DESKTOP_USER_DATA,
});
const backgroundTest = Boolean(isolated) && process.env.KPBL_DESKTOP_E2E_BACKGROUND === '1';
if (backgroundTest && process.platform === 'darwin') app.setActivationPolicy('accessory');
const requestedUserData = app.commandLine.getSwitchValue('user-data-dir');
if (requestedUserData && !path.isAbsolute(requestedUserData))
  throw new Error('USER_DATA_PATH_REQUIRED');
// 同时支持正式构建的标准 Chromium 数据目录参数，安装验收不需要启用专用测试覆盖。
if (isolated || requestedUserData) app.setPath('userData', isolated?.userData ?? requestedUserData);
const windowsAppId = resolveWindowsAppId({
  isPackaged: app.isPackaged,
  isTestIsolation: Boolean(isolated),
});
if (process.platform === 'win32') app.setAppUserModelId(windowsAppId);
const homeDirectory = isolated?.home ?? os.homedir();

function recordMainEvent(entry: MainFallbackLogInput): void {
  const sanitizedFields = sanitizeMainFields(entry.fields);
  if (backend && !blocked) {
    void backend
      .call('diagnostics.recordMainEvent', {
        level: entry.level,
        event: entry.event,
        ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
        fields: sanitizedFields,
      })
      .catch(() => {
        appendMainFallbackLog(homeDirectory, entry);
      });
    return;
  }
  appendMainFallbackLog(homeDirectory, entry);
}

process.on('uncaughtExceptionMonitor', (err) => {
  appendMainFallbackLog(homeDirectory, {
    level: 'error',
    event: 'main.uncaught_exception',
    fields: {
      errorName: err instanceof Error ? err.name : 'UncaughtException',
    },
  });
});

process.on('unhandledRejection', (reason) => {
  recordMainEvent({
    level: 'error',
    event: 'main.unhandled_rejection',
    fields: {
      errorName: reason instanceof Error ? reason.name : 'UnhandledRejection',
    },
  });
});
const rendererFile = path.resolve(directory, '../renderer/index.html');
const developmentURL = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
if (developmentURL && !/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/?$/.test(developmentURL))
  throw new Error('Untrusted development URL');
let expectedURL = '';
let startup: Promise<void> = Promise.resolve();
let window: BrowserWindow | undefined;
let tray: Tray | undefined;
let preferences: Preferences;

/** 所有显示入口遵守隔离测试的后台模式，避免启动、重开或通知点击把测试窗口带到前台。 */
function revealWindow(target = window): void {
  if (!target || target.isDestroyed()) return;
  if (backgroundTest) {
    // 完全隐藏的窗口会被 Chromium 判定为被遮挡并节流合成，Windows 上 Playwright 的可操作性检查
    // 因此每次点击多等约 2 秒；仅 Windows 需要把窗口移到屏幕外并 showInactive，既不抢焦点也保持满速渲染。
    // macOS/Linux 隐藏窗口不会触发该节流，保持完全不显示以免干扰既有 e2e 契约。
    if (process.platform === 'win32') {
      target.setSkipTaskbar(true);
      target.setPosition(-32000, -32000);
      target.showInactive();
    }
    return;
  }
  target.show();
}

const currentResolvedLocale = () => {
  const pref = preferences?.read().locale ?? 'system';
  if (Boolean(isolated) && pref === 'system') {
    return 'zh-CN' as const;
  }
  return resolveDesktopLocale(pref, app.getLocale());
};
const notices = new NativeNotices(
  () => Boolean(!backgroundTest && window && (!window.isVisible() || !window.isFocused())),
  (title, body, click) => {
    if (!ElectronNotification.isSupported()) return () => {};
    const notification = new ElectronNotification({ title, body, silent: false });
    notification.on('click', click);
    notification.show();
    return () => {
      notification.removeAllListeners();
      notification.close();
    };
  },
  revealWindow,
  () => (preferences ? preferences.read().general.desktopNotifications : true),
  currentResolvedLocale,
);
let guard: HostGuard;
let supervisor: HostSupervisor | undefined;
// 远程链路只跟随服务代际：共享入口的监听与认证由远程服务订阅它的状态，入口本身不在这里装配。
const remoteLink = new RemoteServiceLink(recordMainEvent);
/** 远程访问服务按需装配：未打开共享设置页时不读取密钥、不监听端口。 */
let remoteAccess: RemoteAccessService | undefined;
/** 出站配对记录与远程窗口按需装配：只有用户连接其他电脑时才读取配对文件。 */
let remoteHosts: RemoteHostStore | undefined;
let remoteWindows: RemoteWindowManager | undefined;
let backend: RpcEndpoint | undefined;
let renderer: RpcEndpoint | undefined;
let connecting = false;
let hostInstanceId = randomUUID();
let controlEpoch = 0;
let quitting = false;
let quitTask: Promise<void> | undefined;
let reconnectTask: Promise<void> | undefined;
let cleanup = Promise.resolve();
let blocked = false;
/**
 * 最近一次检查到的可下载资产：只保存在主进程，页面无法注入 URL。
 * 每次检查都会整体替换（不再有新版本时清空），下载入口以它为准。
 */
let updateCandidate:
  | {
      installer: { name: string; url: string; size: number };
      checksum: { name: string; url: string };
    }
  | undefined;
/** 在途下载的取消句柄；同一时刻只允许一个下载，避免并发写同一临时文件。 */
let updateDownload: AbortController | undefined;
/** 更新检查结果的进程内短缓存（60s），避免用户连点消耗未认证 GitHub API 的 60 次/小时配额。 */
let cachedUpdateCheck:
  | {
      expiresAt: number;
      result: Awaited<ReturnType<typeof checkForDesktopUpdate>>;
    }
  | undefined;
const registry = new Map<string, Workspace>();
const displayMode = currentDisplayMode;

function projectPreferences(
  state: DesktopPersistedState = preferences.read(),
): Output<'preferences.read'> {
  return {
    theme: state.theme,
    mode: displayMode(),
    locale: state.locale,
    resolvedLocale: currentResolvedLocale(),
    typography: state.typography,
    general: state.general,
    confirmations: state.confirmations,
    recent: state.recent.map(({ id, name, root }) => ({
      id,
      name,
      parent: path.dirname(root),
    })),
  };
}

function unavailable(): void {
  notices.reset();
  blocked = true;
  backend = undefined;
  // 宿主不可用时先关闭远程准入，旧代连接不得在状态未知期间继续提交请求。
  remoteLink.invalidate('SERVICE_INVALIDATED');
  if (renderer)
    void renderer
      .sendEvent(
        { type: 'host.unavailable', error: safeError(new Error('HOST_UNAVAILABLE')) },
        'control',
      )
      .catch(() => {});
}
function triggerReconnect(): void {
  setImmediate(() => {
    reconnectTask ??= recover()
      .catch(() => dialog.showErrorBox(...reconnectErrorCopy(currentResolvedLocale())))
      .finally(() => {
        reconnectTask = undefined;
      });
  });
}

async function startHost(): Promise<void> {
  hostInstanceId = randomUUID();
  remoteLink.invalidate('HOST_RESTARTED');
  supervisor = new HostSupervisor(
    guard,
    hostInstanceId,
    path.join(directory, 'daemon.js'),
    homeDirectory,
    unavailable,
    (child) => daemonManager!.bind(child),
  );
  await supervisor.start();
  blocked = false;
}
async function recover(): Promise<void> {
  if (quitTask) return;
  if (!blocked && supervisor && !supervisor.hasExited()) {
    window?.reload();
    return;
  }
  if (supervisor && !supervisor.hasExited()) {
    // 端口失联不代表旧 Host 已退出。先等待真实清理和退出，否则保留 guard。
    await supervisor.shutdown();
  }
  if (quitTask) return;
  const isEn = currentResolvedLocale() === 'en';
  if (guard.inspect().blocked) {
    const answer = await dialog.showMessageBox({
      type: 'warning',
      title: isEn ? 'Verify Previous Execution' : '核查上次执行',
      message: isEn ? 'Previous execution cleanup was not confirmed' : '上次执行未确认完成清理',
      detail: isEn
        ? 'Please inspect and terminate any lingering tool processes and the previous Agent Host before reconnecting. Confirming manually does not mean Kapibala verified every descendant exited; the previous task will not be re-sent.'
        : '请先检查并结束可能残留的工具进程与旧 Agent Host，再确认重新连接。人工确认不代表应用已经自动验证所有后代退出；不会重发上次任务。',
      buttons: isEn ? ['Keep Blocked', 'Checked, Reconnect'] : ['保持阻断', '已检查，重新连接'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (answer.response !== 1 || quitTask) return;
    guard.recover({ confirmed: true, oldHostExited: !supervisor || supervisor.hasExited() });
  }
  registry.clear();
  cleanup = Promise.resolve();
  await startHost();
  if (!quitTask) window?.reload();
}
async function requestQuit(): Promise<void> {
  if (quitTask) return quitTask;
  quitTask = (async () => {
    // 退出时中止在途下载，避免进程结束留下未完成的临时文件。
    updateDownload?.abort();
    // 先关闭远程入口：远端不得在宿主清理期间继续提交请求或结算审批。
    remoteWindows?.closeAll();
    await remoteAccess?.stop().catch(() => {});

    // blocked 且 Host 已退出 = 既有清理未知场景；shutdown 超时或失败会另行置位。
    let unconfirmed = supervisor ? blocked && supervisor.hasExited() : false;
    if (supervisor && !supervisor.hasExited()) {
      try {
        await supervisor.shutdown();
      } catch {
        // 有界等待超时或清理上报失败都只是「清理结果未知」：不能当成功直接退出，
        // 保留异常栅栏并要求显式确认；迟到的真实退出仍会自行收口 guard。
        unconfirmed = true;
      }
    }
    if (unconfirmed) {
      const isEn = currentResolvedLocale() === 'en';
      const answer = await dialog.showMessageBox({
        type: 'warning',
        message: isEn
          ? 'Execution cleanup status is unknown; abnormal exit record will be kept'
          : '执行结果未知，退出后仍保留异常记录',
        detail: isEn
          ? 'Unable to confirm that lingering tool processes have exited. Manual verification will still be required on next launch; quitting now will not clear the recovery guard.'
          : '无法确认旧工具进程已经退出。再次启动仍需人工核查；本次退出不会清除异常栅栏。',
        buttons: isEn ? ['Back to App', 'Keep Record and Quit'] : ['返回应用', '保留记录并退出'],
        defaultId: 0,
        cancelId: 0,
      });
      if (answer.response !== 1) {
        quitTask = undefined;
        return;
      }
    }
    quitting = true;
    notices.reset();
    tray?.destroy();
    tray = undefined;
    renderer?.peer.close();
    window?.destroy();
    app.quit();
  })().catch((error) => {
    quitTask = undefined;
    unavailable();
    const isEn = currentResolvedLocale() === 'en';
    void dialog.showMessageBox({
      type: 'error',
      title: isEn ? 'Cleanup Incomplete' : '清理未完成',
      message: isEn
        ? 'Unable to confirm all tools were cleaned up; abnormal exit record is retained. Please inspect running processes and try quitting again.'
        : '无法确认全部工具已经清理，应用仍保留异常退出记录。请核查进程后重试退出。',
      buttons: isEn ? ['Back to App'] : ['返回应用'],
    });
    throw error;
  });
  return quitTask;
}
// 诊断包等导出产物统一先写同目录临时文件再原子落名：避免观测方（E2E、外部工具）
// 在目标文件刚创建、内容尚未写完的窗口内读到空文件或半截 JSON。
async function writeExportFileAtomically(target: string, content: string): Promise<void> {
  const temp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`,
  );
  try {
    await fs.promises.writeFile(temp, content, { encoding: 'utf8', mode: 0o600 });
    await fs.promises.rename(temp, target);
  } catch (error) {
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function handle(method: Method, params: unknown, source: RpcEndpoint): Promise<unknown> {
  switch (method) {
    // 更新检查只由用户动作触发：不做启动时自动联网，也不进入宿主子进程。
    // 任何网络 / 响应异常都在 update-check 内降级为 unknown，不抛出到这里。
    case 'app.checkUpdate': {
      const now = Date.now();
      const result =
        cachedUpdateCheck && cachedUpdateCheck.expiresAt > now
          ? cachedUpdateCheck.result
          : await checkForDesktopUpdate({
              currentVersion: app.getVersion(),
              platform: process.platform,
              arch: process.arch,
              fetch: (url, init) => net.fetch(url, init),
            });
      if (
        result.status !== 'unknown' &&
        (!cachedUpdateCheck || cachedUpdateCheck.expiresAt <= now)
      ) {
        cachedUpdateCheck = { expiresAt: now + 60_000, result };
      }
      // 只有安装包与摘要清单齐全时才登记下载候选；其余状态清空旧候选，
      // 避免页面拿着过期的「有新版本」结果去下载已被撤下的资产。
      updateCandidate =
        result.status === 'update-available' && result.installer && result.checksum
          ? { installer: result.installer, checksum: result.checksum }
          : undefined;
      recordMainEvent({
        level: result.status === 'unknown' ? 'warn' : 'info',
        event: 'main.update_checked',
        fields: { status: result.status },
      });
      return result;
    }
    // 下载入口不带参数：URL 只来自主进程登记的检查结果，渲染层无法指定下载地址。
    case 'app.downloadUpdate': {
      if (!updateCandidate) return { status: 'failed', reason: 'NO_UPDATE_STATE' };
      if (updateDownload) return { status: 'failed', reason: 'DOWNLOAD_IN_PROGRESS' };
      const candidate = updateCandidate;
      if (
        !isTrustedReleaseUrl(candidate.installer.url) ||
        !isTrustedReleaseUrl(candidate.checksum.url)
      )
        return { status: 'failed', reason: 'UNTRUSTED_SOURCE' };
      const controller = new AbortController();
      updateDownload = controller;
      let lastProgress = 0;
      try {
        const result = await downloadUpdate({
          installer: candidate.installer,
          checksum: candidate.checksum,
          directory: app.getPath('downloads'),
          fetch: (url, init) => net.fetch(url, init),
          signal: controller.signal,
          onProgress: (downloaded, total, final) => {
            // 进度只是展示反馈：节流到 5 次/秒；末帧（final 或已知 total 满额）必定发送，total=0 时也不截断末帧。
            const now = Date.now();
            const isComplete = Boolean(final) || (total > 0 && downloaded === total);
            if (!isComplete && now - lastProgress < 200) return;
            lastProgress = now;
            void source
              .sendEvent({ type: 'update.downloadProgress', downloaded, total }, 'control')
              .catch(() => {});
          },
        });
        if (result.status !== 'downloaded') return result;
        if (controller.signal.aborted || quitting) return { status: 'cancelled' };
        // 只有摘要严格一致且未取消/未退出时才打开安装包，由安装程序提示手动安装。
        const openError = await shell.openPath(result.filePath);
        return { status: 'downloaded', filePath: result.filePath, opened: openError === '' };
      } finally {
        if (updateDownload === controller) updateDownload = undefined;
      }
    }
    case 'app.cancelUpdateDownload':
      updateDownload?.abort();
      return {};
    case 'app.getInfo':
      return {
        name: 'Kapibala',
        version: app.getVersion(),
        testBuild: ['development', 'test'].includes(buildInfo.kind),
        hostInstanceId: source.identity.hostInstanceId,
        controlEpoch: source.identity.controlEpoch,
        platform: process.platform,
        runtimes: {
          electron: process.versions.electron,
          node: process.versions.node,
          chrome: process.versions.chrome,
        },
        notifications: ElectronNotification.isSupported(),
        tray: Boolean(tray),
      };
    case 'app.requestQuit':
      setImmediate(() => {
        void requestQuit().catch(() => {});
      });
      return {};
    case 'app.reconnect':
      triggerReconnect();
      return {};
    case 'app.reload':
      // 恢复界面专用：webContents.reload() 是程序化导航，不受 will-navigate 拦截影响；
      // 只重载当前已校验的页面，不打开新窗口或其它 URL。
      window?.webContents.reload();
      return {};
    case 'app.openExternal': {
      const { url } = PARAMS[method].parse(params);
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
        throw new Error('FORBIDDEN');
      await shell.openExternal(parsed.href);
      return {};
    }
    case 'app.openInEditor':
    case 'app.revealInFolder':
    case 'app.saveExportFile': {
      const parsed = PARAMS[method].parse(params) as Record<string, unknown>;
      const allowedRoots = [
        ...[...registry.values()].filter((item) => item.trusted).map((item) => item.root),
        path.join(homeDirectory, '.kapibala', 'worktrees'),
      ];
      return await handleMainV0114AppAction(method, parsed, {
        allowedRoots,
        isolated: Boolean(isolated),
        parentWindow: window,
      });
    }
    case 'preferences.read':
      return projectPreferences();
    case 'preferences.update': {
      const patch = PARAMS[method].parse(params);
      const next = preferences.patch(patch);
      nativeTheme.themeSource = next.theme;
      syncWindowTheme(window);
      syncNativeMenus();
      const nextState = projectPreferences(next);
      if (renderer) {
        void renderer
          .sendEvent({ type: 'preferences.changed', preferences: nextState }, 'control')
          .catch(() => {});
      }
      return {};
    }
    case 'diagnostics.buildBundle':
    case 'diagnostics.recordMainEvent':
      throw new Error('FORBIDDEN');
    case 'diagnostics.openLogsDir': {
      PARAMS[method].parse(params);
      const logsDir = path.join(homeDirectory, '.kapibala', 'logs');
      fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      if (isolated) {
        return { opened: true };
      }
      const openErr = await shell.openPath(logsDir);
      return { opened: openErr === '' };
    }
    case 'diagnostics.exportBundle': {
      PARAMS[method].parse(params);
      const meta = {
        appVersion: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
      };
      const bundle =
        backend && !blocked
          ? await backend
              .call('diagnostics.buildBundle', meta)
              .catch(() => buildDiagnosticBundleFromMainDisk(homeDirectory, meta))
          : buildDiagnosticBundleFromMainDisk(homeDirectory, meta);
      const e2eTarget = isolated ? process.env.KPBL_DESKTOP_E2E_EXPORT_PATH : undefined;
      if (e2eTarget) {
        await fs.promises.mkdir(path.dirname(e2eTarget), { recursive: true, mode: 0o700 });
        await writeExportFileAtomically(e2eTarget, `${JSON.stringify(bundle, null, 2)}\n`);
        return { saved: true, bundle };
      }
      if (!window || window.isDestroyed()) return { saved: false, bundle };
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const picked = await dialog.showSaveDialog(window, {
        title:
          currentResolvedLocale() === 'en'
            ? 'Export Sanitized Diagnostic Bundle'
            : '导出脱敏诊断包',
        defaultPath: path.join(app.getPath('downloads'), `kapibala-diagnostics-${stamp}.json`),
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (picked.canceled || !picked.filePath) {
        return { saved: false, bundle };
      }
      await writeExportFileAtomically(picked.filePath, `${JSON.stringify(bundle, null, 2)}\n`);
      return { saved: true, bundle };
    }
  }
  if (!backend || blocked) {
    if (method === 'diagnostics.queryLogs') {
      return queryLogsFromMainDisk(homeDirectory, PARAMS[method].parse(params));
    }
    if (method === 'diagnostics.getLogStats') {
      PARAMS[method].parse(params);
      return getLogStatsFromMainDisk(homeDirectory);
    }
    if (method === 'diagnostics.reportClientError') {
      const p = PARAMS[method].parse(params);
      const now = Date.now();
      while (
        offlineClientErrorTimestamps.length > 0 &&
        now - (offlineClientErrorTimestamps[0] ?? 0) >= OFFLINE_CLIENT_ERROR_WINDOW_MS
      ) {
        offlineClientErrorTimestamps.shift();
      }
      if (offlineClientErrorTimestamps.length >= OFFLINE_CLIENT_ERROR_MAX_PER_WINDOW) {
        return {};
      }
      offlineClientErrorTimestamps.push(now);
      appendMainFallbackLog(homeDirectory, {
        level: 'error',
        domain: 'desktop.renderer',
        process: 'renderer',
        event: 'renderer.offline_error',
        fields: {
          errorName: p.errorName.replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 64) || 'ClientError',
        },
      });
      return {};
    }
    throw new Error(blocked && !supervisor ? 'RECOVERY_REQUIRED' : 'HOST_UNAVAILABLE');
  }
  const targetBackend = backend;
  let selection: string | undefined;
  if (method === 'workspace.pick') {
    if (!window || window.isDestroyed()) return null;
    const picked = await dialog.showOpenDialog(window, {
      title: currentResolvedLocale() === 'en' ? 'Select Project Folder' : '选择项目目录',
      properties: ['openDirectory'],
    });
    if (picked.canceled || !picked.filePaths[0]) return null;
    selection = picked.filePaths[0];
  } else if (method === 'workspace.openRecent') {
    const { recentId } = PARAMS[method].parse(params);
    selection = preferences.read().recent.find((item) => item.id === recentId)?.root;
    if (!selection) throw new Error('WORKSPACE_NOT_FOUND');
  }
  const scope = params as { workspaceId?: string };
  if (scope.workspaceId && !registry.has(scope.workspaceId)) throw new Error('FORBIDDEN');
  if (renderer !== source || backend !== targetBackend || blocked)
    throw new Error('HOST_UNAVAILABLE');
  const assertCurrent = () => {
    if (renderer !== source || backend !== targetBackend || blocked) {
      throw new Error('HOST_UNAVAILABLE');
    }
  };
  assertCurrent();
  const result = await targetBackend.call(method, params as never, selection);
  assertCurrent();
  if (
    [
      'workspace.openDefault',
      'workspace.addProject',
      'workspace.pick',
      'workspace.openRecent',
      'workspace.confirmTrust',
    ].includes(method) &&
    result
  ) {
    let workspace = result as Workspace;
    if (workspace.kind === 'project') {
      const previous = preferences.read().recent.find((item) => item.root === workspace.root);
      const alias = ProjectNameSchema.safeParse(previous?.name);
      if (method !== 'workspace.addProject' && alias.success) {
        if (workspace.trusted && method !== 'workspace.pick') {
          assertCurrent();
          workspace = (await targetBackend.call('workspace.addProject', {
            workspaceId: workspace.id,
            name: alias.data,
            trustToken: workspace.trustToken,
            acceptTrust: false,
          })) as Workspace;
          assertCurrent();
        } else workspace.name = alias.data;
      }
      if (method !== 'workspace.pick' && workspace.trusted)
        preferences.recent(workspace.root, workspace.name);
      const recent = preferences.read().recent.find((item) => item.root === workspace.root);
      workspace.recentId = recent?.id;
      workspace.createdAt = recent?.createdAt;
    }
    guard.register({ id: workspace.id, root: workspace.root });
    registry.set(workspace.id, workspace);
    return workspace;
  }
  if (method === 'session.create' || method === 'session.open')
    notices.open((result as { sessionId: string }).sessionId);
  if (method === 'session.close') notices.close((params as { sessionId: string }).sessionId);
  if (
    method === 'external.subscribe' ||
    method === 'external.prompt' ||
    method === 'external.setConfig' ||
    method === 'external.approve' ||
    method === 'external.cancel' ||
    method === 'external.close' ||
    method === 'external.delete'
  ) {
    notices.dismissExternal((params as { sessionId: string }).sessionId);
  }
  return result;
}
let pendingReady = false;
async function connect(): Promise<void> {
  if (connecting) {
    pendingReady = true;
    return;
  }
  connecting = true;
  pendingReady = false;
  try {
    await startup;
    await cleanup;
    if (!window || window.isDestroyed()) return;
    if (!backend) registry.clear();
    notices.reset();
    const epoch = ++controlEpoch;
    const { port1, port2 } = new MessageChannelMain();
    const targetWindow = window;
    const rpc: RpcEndpoint = new RpcEndpoint(
      { hostInstanceId, controlEpoch: epoch },
      (frame) => port1.postMessage(frame),
      () => {},
      (method, params) => {
        if (renderer !== rpc) throw new Error('HOST_UNAVAILABLE');
        return handle(method, params, rpc);
      },
      (reason) => {
        port1.close();
        if (renderer !== rpc) return;
        const pending = rpc.peer.pendingBytes('data');
        recordMainControlClosed(homeDirectory, epoch, reason, pending, hostInstanceId);
        notices.reset();
        renderer = undefined;
        if (!isWindowOnlyCloseReason(reason)) {
          backend = undefined;
          remoteLink.invalidate('SERVICE_INVALIDATED');
          cleanup =
            supervisor?.detach().catch(() => {
              unavailable();
              throw new Error('SESSION_CLEANUP_FAILED');
            }) ?? Promise.resolve();
          const alive = Boolean(supervisor && !supervisor.hasExited());
          const retry = shouldAutoReconnectControl(reason, Boolean(quitTask), blocked, alive);
          void cleanup.then(() => retry && triggerReconnect()).catch(() => {});
        }
      },
    );
    renderer = rpc;
    let attachFailed = false;
    if (supervisor && !blocked && !backend)
      try {
        const attached = await supervisor.attach(epoch, async (notification) => {
          notices.observe(notification);
          const activeRenderer = renderer;
          if (!activeRenderer) return;
          const lane = notificationLane(notification.type);
          try {
            await activeRenderer.sendEvent(notification, lane);
          } catch (error) {
            const code = extractMainErrorCode(error, 'OUTPUT_CONGESTED');
            if (lane === 'data' && code === 'OUTPUT_CONGESTED') return;
            activeRenderer.peer.close(code);
          }
        });
        backend = attached.rpc;
        // 共享入口必须先于首次附着就绪，身份存储故障不能阻断本地桌面启动。
        try {
          ensureRemoteAccess();
        } catch {
          remoteAccess = undefined;
        }
        remoteLink.attach({ hostInstanceId, controlEpoch: epoch }, attached.remotePort);
        recordMainEpochConnected(homeDirectory, epoch, hostInstanceId);
      } catch {
        attachFailed = true;
        notices.reset();
        blocked = true;
        backend = undefined;
        remoteLink.invalidate('SERVICE_INVALIDATED');
      }
    if (renderer !== rpc || window !== targetWindow || targetWindow.isDestroyed()) {
      port1.close();
      port2.close();
      return;
    }
    port1.on('message', (event) => {
      if (renderer === rpc && window === targetWindow && !targetWindow.isDestroyed())
        void rpc.peer.receive(event.data);
    });
    port1.on('close', () => rpc.peer.close());
    port1.start();
    targetWindow.webContents.postMessage(
      'kpbl:connected',
      { hostInstanceId, controlEpoch: epoch },
      [port2],
    );
    if (blocked) {
      const code = !supervisor && !attachFailed ? 'RECOVERY_REQUIRED' : 'HOST_UNAVAILABLE';
      void rpc
        .sendEvent({ type: 'host.unavailable', error: safeError(new Error(code)) }, 'control')
        .catch(() => {});
    }
  } finally {
    connecting = false;
    if (pendingReady && !renderer && window && !window.isDestroyed()) {
      pendingReady = false;
      void connect().catch(unavailable);
    }
  }
}
/**
 * 按需装配远程访问服务。
 * 前置约束：只在 ready 之后、且渲染层通过受信 IPC 请求时创建；密钥读取与端口监听都推迟到这里。
 * 失败边界：身份或授权文件不可用时抛 REMOTE_STORAGE_UNAVAILABLE，调用方据此在设置页展示不可用原因，
 *   而不是在宽松权限下继续使用同一份凭据。
 * 设计取舍：监听地址固定选一个私网地址——同时绑多网卡会让「哪个地址能用」不可预测。
 */
function ensureRemoteAccess(): RemoteAccessService {
  if (remoteAccess) return remoteAccess;
  remoteAccess = new RemoteAccessService({
    homeDirectory,
    listenPort: 47831,
    link: remoteLink,
    grants: new RemoteGrantStore(homeDirectory),
    hostName: os.hostname(),
    workspaces: () => [...registry.values()].map((item) => ({ id: item.id, name: item.name })),
    notify: (status) => {
      try {
        window?.webContents.send('kpbl:remote.status', status);
      } catch {
        // 窗口已销毁时忽略；状态可在下次请求时重新读取。
      }
    },
    audit: (event, fields) =>
      recordMainEvent({ level: 'info', event, sessionId: 'desktop-remote', fields }),
  });
  remoteAccess.start();
  return remoteAccess;
}
/** 只展示已成功绑定的地址，避免未监听的网卡被误用。 */
function remoteStatus(): RemoteStatus {
  return ensureRemoteAccess().status();
}
/** 出站主机列表投影：配对记录 + 当前连接阶段 + 本机设备指纹。 */
function remoteHostStatus(): { hosts: RemoteHostSummary[]; deviceFingerprint?: string } {
  const deviceFingerprint = loadLocalDeviceFingerprint(homeDirectory);
  return {
    hosts: ensureRemoteWindows().summaries(),
    ...(deviceFingerprint ? { deviceFingerprint } : {}),
  };
}
/**
 * 按需装配出站配对记录与远程窗口管理器。
 * 前置约束：只在渲染层通过受信 IPC 请求时创建；配对文件与设备身份都推迟到这里读取。
 * 设计取舍：窗口创建复用入口的 `createWindow`，管理器只负责登记表、连接与端口。
 */
function ensureRemoteWindows(): RemoteWindowManager {
  if (remoteWindows) return remoteWindows;
  const hosts = new RemoteHostStore(homeDirectory);
  remoteHosts = hosts;
  remoteWindows = new RemoteWindowManager({
    createWindow: (hostId, title) =>
      createWindow({
        preload: path.join(directory, '../preload/remote.cjs'),
        query: { remoteHost: hostId },
        title,
        detached: true,
      }),
    hosts,
    identity: () => loadRemoteIdentity(homeDirectory),
    deviceName: os.hostname(),
    locale: currentResolvedLocale,
    audit: (event, fields) =>
      recordMainEvent({ level: 'info', event, sessionId: 'desktop-remote', fields }),
    notifyMain: () => {
      try {
        window?.webContents.send('kpbl:remote.hosts', remoteHostStatus());
      } catch {
        /* 窗口已销毁时忽略；状态可在下次请求时重新读取。 */
      }
    },
  });
  remoteWindows.startAutoConnect();
  return remoteWindows;
}

function createWindow(variant?: AppWindowVariant): ReturnType<typeof createAppWindow> {
  const host: AppWindowHost = {
    backgroundTest,
    readWindowPreferences: () => preferences.read(),
    saveWindowBounds: (width, height) => preferences.bounds(width, height),
    isQuitting: () => quitting,
    hasTray: () => Boolean(tray),
    requestQuit,
    resolveLocale: currentResolvedLocale,
    recordMainEvent,
    onRendererGone: () => renderer?.peer.close('RENDERER_GONE'),
    onMainFrameNavigated: () => {
      if (renderer) renderer.peer.close('RENDERER_NAVIGATED');
    },
    ticketSlots: daemonManager?.ticketSlots,
    revokeWindow: (id) => daemonManager?.revokeWindow(id),
    loopbackEndpoint: () => daemonManager?.loopbackEndpoint() ?? null,
    onWindowClosed: (target) => {
      if (window === target) window = undefined;
    },
    reveal: revealWindow,
  };
  return createAppWindow(
    { directory, rendererFile, developmentURL, brandIconFile, windowsAppId },
    host,
    variant,
  );
}
function createMainWindow(): void {
  const created = createWindow();
  window = created.win;
  expectedURL = created.expectedURL;
  // 仅当存在已保存的配对记录时才在后台预热远程连接，首启与未使用远程功能的用户零开销。
  if (fs.existsSync(path.join(homeDirectory, '.kapibala', 'remote', 'hosts.json'))) {
    setTimeout(() => {
      try {
        ensureRemoteWindows();
      } catch {
        /* 远程存储不可用时不阻断主窗口。 */
      }
    }, 300).unref();
  }
}

/** 菜单与托盘菜单统一按当前语言重建；动作只做转发，不在这里承载业务。 */
function syncNativeMenus(): void {
  const lang = currentResolvedLocale();
  const actions: AppMenuActions = {
    recover: () => {
      void recover().catch(() => {});
    },
    quit: () => {
      void requestQuit().catch(() => {});
    },
  };
  setApplicationMenu(lang, actions);
  if (tray) applyTrayMenu(tray, lang, { ...actions, show: () => revealWindow() });
}

if (!app.isPackaged && process.send && process.env.KPBL_DESKTOP_DEV_TOKEN) {
  process.on('message', (message: unknown) => {
    const command = message as { kind?: string; token?: string };
    if (command?.kind === 'kpbl:dev-stop' && command.token === process.env.KPBL_DESKTOP_DEV_TOKEN)
      void requestQuit().catch(() => {});
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    revealWindow();
  });
  app.on('before-quit', (event) => {
    if (!quitting) {
      event.preventDefault();
      void requestQuit().catch(() => {});
    }
  });
  app.on('activate', () => {
    if (backgroundTest) return;
    if (window) revealWindow();
    else createMainWindow();
  });
  void app.whenReady().then(async () => {
    preferences = new Preferences(app.getPath('userData'));
    guard = new HostGuard(app.getPath('userData'));
    daemonManager = new LocalDaemonManager(
      homeDirectory,
      app.getPath('userData'),
      developmentURL ? new URL(developmentURL).origin : undefined,
    );
    blocked = guard.inspect().blocked;
    syncNativeMenus();
    const isTrustedMainFrameEvent = (
      event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent,
    ): boolean =>
      !(
        !window ||
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        normalizeMainFrameUrl(event.senderFrame.url) !== expectedURL
      );
    // 首帧同步读取已在内存中的主题枚举；不读取配置，不开放通用同步 RPC。
    ipcMain.on('kpbl:bootstrap-theme', (event) => {
      event.returnValue = isTrustedMainFrameEvent(event) ? displayMode() : 'light';
    });
    ipcMain.on('kpbl:ready', (event) => {
      if (!isTrustedMainFrameEvent(event) || renderer) return;
      void connect().catch(unavailable);
    });
    daemonManager.registerPrepareIpc(isTrustedMainFrameEvent);
    ipcMain.handle('kpbl:reconnect', (event) => {
      if (!isTrustedMainFrameEvent(event)) throw new Error('FORBIDDEN');
      triggerReconnect();
    });
    // 远程访问：只接受主窗口主框架的请求；参数在白名单内逐项校验，不接受任意透传。
    registerRemoteIpc({
      trusted: isTrustedMainFrameEvent,
      normalizeUrl: normalizeMainFrameUrl,
      status: remoteStatus,
      service: ensureRemoteAccess,
      hosts: () => {
        ensureRemoteWindows();
        return remoteHosts as RemoteHostStore;
      },
      windows: ensureRemoteWindows,
      hostStatus: remoteHostStatus,
      sharingPatch: parseSharingPatch,
    });

    // 预览只接受来自当前主页面的登记请求：其它帧/来源一律拒绝，避免把任意内容塞进协议表。
    ipcMain.handle('kpbl:preview', (event, html: unknown) => {
      if (!isTrustedMainFrameEvent(event)) throw new Error('FORBIDDEN');
      if (typeof html !== 'string' || html.length > HTML_PREVIEW_LIMIT)
        throw new Error('PREVIEW_INVALID');
      return previewUrl(previews.publish(html));
    });
    // 本地图片预览只接受来自当前主页面的读取请求，且严格限制在已登记工作区、已验真受管工作树与系统临时目录内（硬排除 ~/.kapibala 凭据区）。
    ipcMain.handle('kpbl:preview-file', async (event, params: unknown) => {
      if (!isTrustedMainFrameEvent(event)) throw new Error('FORBIDDEN');
      if (typeof params !== 'object' || params === null) throw new Error('PREVIEW_INVALID');
      const { path: rawPath, root } = params as { path?: unknown; root?: unknown };
      if (typeof rawPath !== 'string' || (root !== undefined && typeof root !== 'string'))
        throw new Error('PREVIEW_INVALID');
      const workspaceRoots = [...registry.values()].map((item) => item.root);
      if (
        root !== undefined &&
        !isAllowedLocalPreviewPath(root, { workspaceRoots, homeDirectory })
      ) {
        throw new Error('FORBIDDEN');
      }
      const target = resolveLocalImagePath(rawPath, root);
      if (!target) throw new Error('PREVIEW_INVALID');
      if (!isAllowedLocalPreviewPath(target, { workspaceRoots, homeDirectory }))
        throw new Error('FORBIDDEN');
      return readImageDataUrl(target);
    });
    // 预览面板元素拾取（Design Mode）：仅允许主窗口主帧针对已校验的沙箱/回环子帧执行只读一次性拾取。
    ipcMain.handle('kpbl:preview-pick-element', async (event, rawTargetUrl: unknown) => {
      const win = window;
      if (!isTrustedMainFrameEvent(event) || !win) throw new Error('FORBIDDEN');
      const hostOrigin = developmentURL ? new URL(developmentURL).origin : undefined;
      return await handlePreviewPickElement(win, rawTargetUrl, hostOrigin, (status) =>
        recordMainEvent({ level: 'info', event: 'main.preview_picker', fields: { status } }),
      );
    });
    nativeTheme.on('updated', () => {
      syncWindowTheme(window);
      if (renderer)
        void renderer
          .sendEvent({ type: 'theme.changed', mode: displayMode() }, 'control')
          .catch(() => {});
    });
    if (!backgroundTest && process.platform !== 'darwin') {
      try {
        tray = createTray(nativeImage.createFromPath(brandIconFile));
        syncNativeMenus();
        tray.on('click', () => revealWindow());
      } catch {
        tray = undefined;
      }
    }
    installAppProtocol(path.resolve(directory, '../renderer'));
    installPreviewProtocol(previews);
    createMainWindow();
    if (backgroundTest) {
      recordMainEvent({
        level: 'info',
        event: 'main.e2e_background',
        fields: { status: 'hidden' },
      });
    }
    if (!blocked)
      startup = startHost().catch(() => {
        unavailable();
      });
  });
}
