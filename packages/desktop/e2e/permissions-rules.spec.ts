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

test('权限设置页支持新增与删除规则，并支持批准项目 .kapibala/permissions.json 待确认摘要', async () => {
  const rawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-electron-perm-home-'));
  const home = fs.realpathSync.native(rawHome);
  const userData = path.join(home, 'desktop-state');
  const projectDir = path.join(home, 'demo-project');
  fs.mkdirSync(path.join(home, '.kapibala'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, '.kapibala'), { recursive: true });

  // 预置模型配置（项目信任通过真实「新建项目 → 信任文件夹并创建」交互完成）
  fs.writeFileSync(
    path.join(home, '.kapibala', 'settings.json'),
    JSON.stringify({
      profiles: [
        {
          id: 'fixture',
          name: '离线权限测试模型',
          provider: 'openai-compatible',
          modelName: 'fixture',
          baseURL: 'http://127.0.0.1:1/v1',
          apiKeyEnv: 'FIXTURE_KEY',
          apiKey: 'test-only-perm-credential',
          contextWindow: 32000,
        },
      ],
      defaultModel: 'fixture',
    }),
  );

  fs.writeFileSync(
    path.join(projectDir, '.kapibala', 'permissions.json'),
    JSON.stringify(
      {
        version: 1,
        rules: [
          {
            id: 'proj_vitest',
            action: 'run_command',
            resource: 'vitest run*',
            effect: 'allow',
            maxClass: 'workspace-write',
          },
          {
            id: 'proj_net_strip',
            action: 'web_fetch',
            resource: 'https://blocked.example/*',
            effect: 'allow',
            maxClass: 'network',
          },
        ],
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

    // 1. 经真实 UI 注册并授信测试项目工作区
    await app.evaluate(({ dialog }, selection) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selection] });
    }, projectDir);
    await page.getByRole('button', { name: /会话空间：|选择空间/ }).click();
    await page.getByRole('menuitem', { name: '新建项目' }).click();
    const creation = page.getByRole('dialog', { name: '创建项目', exact: true });
    await creation.getByRole('textbox', { name: '项目名称', exact: true }).fill('权限规则项目');
    await creation.getByRole('button', { name: '选择文件夹', exact: true }).click();
    await creation.getByRole('button', { name: '创建项目', exact: true }).click();
    await page
      .getByRole('dialog', { name: '信任此文件夹吗？', exact: true })
      .getByRole('button', { name: '信任文件夹并创建', exact: true })
      .click();
    await expect(page.getByRole('button', { name: '会话空间：权限规则项目' })).toBeVisible();

    // 2. 打开设置中心 -> 权限审批页
    await page.getByRole('button', { name: '打开设置' }).click();
    const settingsStage = page.getByRole('region', { name: '设置中心', exact: true });
    await expect(settingsStage).toBeVisible();

    await settingsStage.getByRole('tab', { name: '权限审批', exact: true }).click();
    await expect(page.getByText('权限规则与审批记忆', { exact: true })).toBeVisible();

    // 1. 核验待确认项目规则摘要横幅与高危条目剔除提示，点击「批准项目规则」
    const pendingRegion = page.getByRole('region', {
      name: '待确认项目权限规则文件（.kapibala/permissions.json）',
    });
    await expect(pendingRegion).toBeVisible();
    await expect(pendingRegion.getByText(/已自动剔除 1 条高危项目 allow 规则/)).toBeVisible();
    await pendingRegion.getByRole('button', { name: '批准项目规则', exact: true }).click();

    // 批准后横幅消失，合法项目规则出现在列表，且摘要仅写入 ~/.kapibala/trust-digests.json
    await expect(pendingRegion).toHaveCount(0);
    await expect(page.getByText('vitest run*', { exact: true })).toBeVisible();
    expect(fs.existsSync(path.join(home, '.kapibala', 'trust-digests.json'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.kapibala', 'trust-digests.json'))).toBe(false);

    // 2. 在内联表单中新增一条全局规则并核验展示与持久化
    await page.getByLabel('资源模式', { exact: true }).fill('pnpm test*');
    await page.getByRole('button', { name: '添加规则', exact: true }).click();
    await expect(page.getByText('pnpm test*', { exact: true })).toBeVisible();

    const globalPermPath = path.join(home, '.kapibala', 'permissions.json');
    expect(fs.existsSync(globalPermPath)).toBe(true);
    expect(fs.readFileSync(globalPermPath, 'utf8')).toContain('pnpm test*');

    // 3. 点击一键删除按钮移除刚添加的规则
    await page
      .getByRole('button', { name: '删除权限规则 run_command pnpm test*', exact: true })
      .click();
    await expect(page.getByText('pnpm test*', { exact: true })).toHaveCount(0);

    await stop(app);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});
