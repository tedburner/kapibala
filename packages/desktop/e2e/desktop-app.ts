import { type ElectronApplication, type Page, _electron as electron } from '@playwright/test';

/** 显式启用有窗口调试时保留原生显示和焦点，普通验收在后台通过 DevTools 操作窗口。 */
export const showTestWindows = process.env.KPBL_DESKTOP_E2E_SHOW === '1';

type LaunchOptions = NonNullable<Parameters<typeof electron.launch>[0]>;

/** 统一注入测试窗口模式；调用方仍须传入已隔离且白名单过滤过的 Electron 环境。 */
export async function launchDesktop(options: LaunchOptions & { env: Record<string, string> }) {
  const background = !showTestWindows && options.env.KPBL_DESKTOP_E2E === '1';
  const application = await electron.launch({
    ...options,
    env: { ...options.env, KPBL_DESKTOP_E2E_BACKGROUND: background ? '1' : '0' },
  });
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
