import {
  type ElectronApplication,
  type Page,
  type TestInfo,
  _electron as electron,
} from '@playwright/test';

/** 显式启用有窗口调试时保留原生显示和焦点，普通验收在后台通过 DevTools 操作窗口。 */
export const showTestWindows = process.env.KPBL_DESKTOP_E2E_SHOW === '1';

type LaunchOptions = NonNullable<Parameters<typeof electron.launch>[0]>;

/** 单路日志最多保留的尾部字符数：长会话只关心失败前的上下文，避免撑高 worker 内存。 */
const MAX_DIAGNOSTIC_CHARS = 256 * 1024;

interface DesktopDiagnostics {
  application: ElectronApplication;
  label: string;
  main: string[];
  renderer: string[];
  pageErrors: string[];
}

const diagnostics: DesktopDiagnostics[] = [];
const pagesWithDiagnostics = new WeakSet<Page>();

/** 截断式追加：超过上限时从头部丢弃旧片段，保留最近输出。 */
function appendBounded(bucket: string[], text: string): void {
  bucket.push(text);
  let size = bucket.reduce((total, chunk) => total + chunk.length, 0);
  while (bucket.length > 1 && size > MAX_DIAGNOSTIC_CHARS) {
    size -= bucket.shift()?.length ?? 0;
  }
}

function captureFor(application: ElectronApplication): DesktopDiagnostics | undefined {
  for (let index = diagnostics.length - 1; index >= 0; index -= 1) {
    if (diagnostics[index].application === application) return diagnostics[index];
  }
  return undefined;
}

/**
 * 为渲染层页面挂 console / pageerror 采集。
 * 幂等：`launchDesktop` 的 window 事件与 `firstWindow` 都会调用，同一 Page 只挂一次。
 * 失败边界：窗口在 launch 阶段关闭时静默跳过，不阻断主流程。
 */
function attachPageDiagnostics(application: ElectronApplication, page: Page): void {
  if (pagesWithDiagnostics.has(page)) return;
  pagesWithDiagnostics.add(page);
  const capture = captureFor(application);
  if (!capture) return;
  page.on('console', (message) => {
    appendBounded(capture.renderer, `[console.${message.type()}] ${message.text()}\n`);
  });
  page.on('pageerror', (error) => {
    const detail = error.stack ?? error.message;
    appendBounded(capture.renderer, `[pageerror] ${detail}\n`);
    capture.pageErrors.push(`[${capture.label}] ${error.message}`);
  });
}

/**
 * 返回当前用例期间各 Electron 渲染窗口捕获到的全部未处理 `pageerror`。
 * 供 `e2e/support/test.ts` 的自动夹具在用例收尾阶段执行零容忍断言，避免渲染异常被静默吞掉。
 */
export function collectPageErrors(): string[] {
  return diagnostics.flatMap((capture) => capture.pageErrors);
}

/**
 * 清空当前测试累积的诊断日志；由 `e2e/support/test.ts` 的自动夹具在测试前后调用。
 * 前置约束：单 worker 顺序执行；若未来开启多 worker，需把缓冲改为按 testInfo 隔离。
 */
export function resetDiagnostics(): void {
  diagnostics.length = 0;
}

/**
 * 失败时把各 Electron 实例的主进程 stdout/stderr 与渲染层日志挂为报告附件。
 * 附件名带 `app-N` 序号，覆盖同一用例内重启多个实例的场景（如 Host 崩溃恢复）。
 * 失败边界：仅在夹具判定 `status !== expectedStatus` 时调用，不干扰通过用例的报告体积。
 */
export async function attachFailureDiagnostics(testInfo: TestInfo): Promise<void> {
  for (const capture of diagnostics) {
    await testInfo.attach(`${capture.label}-main.log`, {
      body: capture.main.join('') || '(no main process output)\n',
      contentType: 'text/plain',
    });
    await testInfo.attach(`${capture.label}-renderer.log`, {
      body: capture.renderer.join('') || '(no renderer console output)\n',
      contentType: 'text/plain',
    });
  }
}

/** 统一注入测试窗口模式；调用方仍须传入已隔离且白名单过滤过的 Electron 环境。 */
export async function launchDesktop(options: LaunchOptions & { env: Record<string, string> }) {
  const background = !showTestWindows && options.env.KPBL_DESKTOP_E2E === '1';
  const application = await electron.launch({
    ...options,
    env: { ...options.env, KPBL_DESKTOP_E2E_BACKGROUND: background ? '1' : '0' },
  });
  const capture: DesktopDiagnostics = {
    application,
    label: `app-${diagnostics.length + 1}`,
    main: [],
    renderer: [],
    pageErrors: [],
  };
  diagnostics.push(capture);
  const child = application.process();
  child.stdout?.on('data', (chunk: Buffer | string) => {
    appendBounded(capture.main, `[stdout] ${String(chunk)}`);
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    appendBounded(capture.main, `[stderr] ${String(chunk)}`);
  });
  application.on('window', (page) => attachPageDiagnostics(application, page));
  if (background) {
    try {
      await application.evaluate(({ dialog }) => {
        const unexpectedDialog = async () => {
          throw new Error('Background Electron tests must stub native dialogs explicitly');
        };
        dialog.showOpenDialog = unexpectedDialog;
        dialog.showSaveDialog = unexpectedDialog;
        dialog.showMessageBox = unexpectedDialog;
      });
    } catch (error) {
      await application.close().catch(() => {});
      throw error;
    }
  }
  return application;
}

/** 禁用入场动效以稳定点击坐标；后台模式只使用 Playwright 的页面焦点模拟。 */
export async function firstWindow(application: ElectronApplication) {
  const page = await application.firstWindow();
  attachPageDiagnostics(application, page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  if (showTestWindows) {
    await application.evaluate(({ app, BrowserWindow }) => {
      if (process.platform === 'darwin') app.focus({ steal: true });
      BrowserWindow.getAllWindows()[0]?.focus();
    });
    await page.bringToFront();
  }
  return page;
}

/** 后台只捕获测试页面的复制内容；显式有窗口调试仍覆盖系统剪贴板链路。 */
export async function captureClipboard(application: ElectronApplication, page: Page) {
  if (showTestWindows) return () => application.evaluate(({ clipboard }) => clipboard.readText());
  const capture = await page.evaluateHandle(() => {
    const contents = { text: '' };
    navigator.clipboard.writeText = async (text) => {
      contents.text = text;
    };
    return contents;
  });
  return () => capture.evaluate(({ text }) => text);
}
