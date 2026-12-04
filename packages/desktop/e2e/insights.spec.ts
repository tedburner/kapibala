/// <reference path="../src/renderer/global.d.ts" />
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionManager } from '@kiturone/kapibala';
import { type ElectronApplication, _electron as electron, expect, test } from '@playwright/test';
import { desktopLaunchEnv } from '../scripts/launch-env.mjs';

const entry = path.resolve('.');

/** 与桌面验收主用例一致的隔离环境；宿主注入变量不能进入主进程。 */
function environment(home: string, userData: string): Record<string, string> {
  return desktopLaunchEnv(process.env, {
    KPBL_DESKTOP_E2E: '1',
    KPBL_DESKTOP_HOME: home,
    KPBL_DESKTOP_USER_DATA: userData,
  });
}

/** 按减少动效启动，避免布局位移让自动化点击落在移动前坐标。 */
async function firstWindow(app: ElectronApplication) {
  const page = await app.firstWindow();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await app.evaluate(({ app, BrowserWindow }) => {
    if (process.platform === 'darwin') app.focus({ steal: true });
    BrowserWindow.getAllWindows()[0]?.focus();
  });
  await page.bringToFront();
  return page;
}

test('洞察大盘读取真实会话派生索引并支持窗口切换与重建', async () => {
  const testInfo = test.info();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-electron-insights-'));
  const userData = path.join(home, 'desktop-state');
  const defaultRoot = path.join(home, '.kapibala/workspaces/default');
  fs.mkdirSync(defaultRoot, { recursive: true });
  fs.writeFileSync(
    path.join(home, '.kapibala/settings.json'),
    JSON.stringify({
      profiles: [
        {
          id: 'fixture',
          name: '离线验收模型',
          provider: 'openai-compatible',
          modelName: 'fixture',
          baseURL: 'http://127.0.0.1:1/v1',
          apiKeyEnv: 'FIXTURE_KEY',
          apiKey: 'test-only-offline-key',
          contextWindow: 32000,
        },
      ],
      defaultModel: 'fixture',
    }),
  );
  // 落一个真实会话文件：洞察扫描只读取用户级会话 JSONL，不依赖 UI 运行产生的内存数据。
  const seeded = await new SessionManager({
    workspaceRoot: defaultRoot,
    projectRootMode: 'exact',
    homeDirectory: home,
  }).create();
  await seeded.store.append({
    role: 'user',
    content: [{ type: 'text', text: '洞察大盘验收会话' }],
  });
  await seeded.store.append({
    role: 'assistant',
    content: [{ type: 'text', text: '已记录该会话。' }],
  });
  await seeded.release();

  const app = await electron.launch({ args: [entry], env: environment(home, userData) });
  const page = await firstWindow(app);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.getByRole('button', { name: '打开洞察大盘', exact: true }).click();
    const stage = page.getByRole('region', { name: '洞察大盘', exact: true });
    await expect(stage).toBeVisible();

    await expect(stage.getByText('Token 总量', { exact: true })).toBeVisible();
    await expect(stage.getByText('预估费用', { exact: true })).toBeVisible();
    await expect(stage.getByText('缓存命中率', { exact: true })).toBeVisible();
    await expect(stage.getByText('会话与子代理', { exact: true })).toBeVisible();
    // 会话计数来自真实 JSONL 扫描，不伪造 usage。
    await expect(
      stage.locator('article.kpbl-insights-card', { hasText: '会话与子代理' }).locator('strong'),
    ).toHaveText('1');

    const heatmap = stage.getByRole('list', { name: '每日 token 热力' });
    await expect(heatmap.getByRole('listitem')).toHaveCount(7);
    await testInfo.attach('insights-zh', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });
    await stage.getByRole('radio', { name: '30 天' }).click();
    await expect(heatmap.getByRole('listitem')).toHaveCount(30);

    const rebuild = stage.getByRole('button', { name: '重建索引' });
    await rebuild.click();
    await expect(rebuild).toBeEnabled();
    // 重建固定回到 7 天窗口，标签与数据保持一致。
    await expect(heatmap.getByRole('listitem')).toHaveCount(7);

    await page.getByRole('button', { name: '打开设置', exact: true }).click();
    const settings = page.getByRole('region', { name: '设置中心' });
    await settings.getByRole('tab', { name: '常规', exact: true }).click();
    await settings.getByRole('combobox', { name: '界面语言', exact: true }).click();
    await page.getByRole('option', { name: 'English', exact: true }).click();
    await page.getByRole('button', { name: 'Back to Workspace', exact: true }).click();
    await page.getByRole('button', { name: 'Open Insights', exact: true }).click();
    const englishStage = page.getByRole('region', { name: 'Insights Dashboard', exact: true });
    await expect(englishStage.getByText('Total tokens', { exact: true })).toBeVisible();
    const englishHeatmap = englishStage.getByRole('list', { name: 'Daily token usage' });
    await expect(englishHeatmap.getByRole('listitem').first()).toContainText(/0 tokens/);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(800, 600));
    await page.evaluate(() => window.kapibala.preferences.update('dark'));
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await testInfo.attach('insights-en-narrow-dark', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });
    expect(errors).toEqual([]);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});
