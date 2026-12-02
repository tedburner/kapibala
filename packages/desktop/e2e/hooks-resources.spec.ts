/// <reference path="../src/renderer/global.d.ts" />
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ElectronApplication, _electron as electron, expect, test } from '@playwright/test';
import { desktopLaunchEnv } from '../scripts/launch-env.mjs';

const entry = path.resolve('.');

function environment(home: string, userData: string): Record<string, string> {
  return desktopLaunchEnv(process.env, {
    KPBL_DESKTOP_E2E: '1',
    KPBL_DESKTOP_HOME: home,
    KPBL_DESKTOP_USER_DATA: userData,
  });
}

async function stop(app: ElectronApplication) {
  const closed = app.waitForEvent('close', { timeout: 30_000 });
  await app.evaluate(({ app }) => app.quit()).catch(() => {});
  await closed;
}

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

test('资源管理页展示生命周期钩子区块，支持批准项目 .kapibala/hooks.json 摘要并切换单条开关', async () => {
  const rawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-electron-hooks-home-'));
  const home = fs.realpathSync.native(rawHome);
  const userData = path.join(home, 'desktop-state');
  const projectDir = path.join(home, 'hooks-demo-project');
  fs.mkdirSync(path.join(home, '.kapibala'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, '.kapibala'), { recursive: true });

  fs.writeFileSync(
    path.join(home, '.kapibala', 'settings.json'),
    JSON.stringify({
      profiles: [
        {
          id: 'fixture',
          name: '离线钩子测试模型',
          provider: 'openai-compatible',
          modelName: 'fixture',
          baseURL: 'http://127.0.0.1:1/v1',
          apiKeyEnv: 'FIXTURE_KEY',
          apiKey: 'test-only-hooks-credential',
          contextWindow: 32000,
        },
      ],
      defaultModel: 'fixture',
    }),
  );

  fs.writeFileSync(
    path.join(projectDir, '.kapibala', 'hooks.json'),
    JSON.stringify(
      {
        version: 1,
        hooks: {
          PostToolUse: [
            {
              id: 'proj-biome-check',
              matcher: 'write_file|edit_file',
              command: 'pnpm lint',
            },
          ],
        },
      },
      null,
      2,
    ),
  );

  const app = await electron.launch({
    args: [entry],
    env: environment(home, userData),
  });

  try {
    const page = await firstWindow(app);
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();

    // 1. 经真实 UI 新建并信任项目工作区
    await app.evaluate(({ dialog }, selection) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selection] });
    }, projectDir);
    await page.getByRole('button', { name: /会话空间：|选择空间/ }).click();
    await page.getByRole('menuitem', { name: '新建项目' }).click();
    const creation = page.getByRole('dialog', { name: '创建项目', exact: true });
    await creation.getByRole('textbox', { name: '项目名称', exact: true }).fill('钩子测试项目');
    await creation.getByRole('button', { name: '选择文件夹', exact: true }).click();
    await creation.getByRole('button', { name: '创建项目', exact: true }).click();
    await page
      .getByRole('dialog', { name: '信任此文件夹吗？', exact: true })
      .getByRole('button', { name: '信任文件夹并创建', exact: true })
      .click();
    await expect(page.getByRole('button', { name: '会话空间：钩子测试项目' })).toBeVisible();

    // 2. 打开设置中心 -> 资源管理页
    await page.getByRole('button', { name: '打开设置' }).click();
    const settingsStage = page.getByRole('region', { name: '设置中心', exact: true });
    await expect(settingsStage).toBeVisible();

    await settingsStage.getByRole('tab', { name: '资源管理', exact: true }).click();
    await expect(page.getByText('生命周期钩子（Hooks）', { exact: true })).toBeVisible();

    // 3. 核验待确认项目钩子 SHA-256 横幅并点击「批准项目钩子」
    const pendingRegion = page.getByRole('region', {
      name: '待确认项目生命周期钩子文件（.kapibala/hooks.json）',
    });
    await expect(pendingRegion).toBeVisible();
    await pendingRegion.getByRole('button', { name: '批准项目钩子', exact: true }).click();

    await expect(pendingRegion).toHaveCount(0);
    await expect(page.getByText('proj-biome-check', { exact: true })).toBeVisible();
    await expect(page.getByText('匹配：write_file|edit_file', { exact: true })).toBeVisible();
    expect(fs.existsSync(path.join(home, '.kapibala', 'trust-digests.json'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.kapibala', 'trust-digests.json'))).toBe(false);

    // 4. 切换单条钩子启停开关并核验持久化于用户侧 hooks-state.json
    const toggle = page.getByRole('switch', { name: '切换钩子 proj-biome-check 启用状态' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    const stateFile = path.join(home, '.kapibala', 'hooks-state.json');
    expect(fs.existsSync(stateFile)).toBe(true);
    expect(fs.readFileSync(stateFile, 'utf8')).toContain('proj-biome-check');

    await stop(app);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});
