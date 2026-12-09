/// <reference path="../src/renderer/global.d.ts" />
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ElectronApplication, expect, test } from '@playwright/test';
import { desktopLaunchEnv } from '../scripts/launch-env.mjs';
import { firstWindow, launchDesktop } from './desktop-app.js';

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

test.describe
  .serial('v0.1.9 自动化主舞台、沙箱探测与 MCP OAuth', () => {
    let home: string;
    let userData: string;
    let app: ElectronApplication;
    let page: ReturnType<typeof firstWindow> extends Promise<infer T> ? T : never;
    let pageErrors: string[];

    test.beforeEach(async () => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-electron-v019-'));
      userData = path.join(home, 'desktop-state');
      execFileSync('git', ['init', '--quiet', home]);
      app = await launchDesktop({ args: [entry], env: environment(home, userData) });
      page = await firstWindow(app);
      pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      await expect(
        page.getByRole('button', { name: '自动化与定时任务', exact: true }),
      ).toBeVisible();
    });

    test.afterEach(async () => {
      await stop(app);
      fs.rmSync(home, { recursive: true, force: true });
    });

    test('左侧栏进入自动化舞台，支持新建、启停、立即试跑与删除并查询沙箱状态', async () => {
      await page.getByRole('button', { name: '自动化与定时任务', exact: true }).click();
      const stage = page.getByRole('region', { name: '自动化与定时任务', exact: true });
      await expect(stage).toBeVisible();
      await expect(stage.getByText('暂无定时任务', { exact: true })).toBeVisible();

      // 新建定时任务并校验落盘与界面渲染
      await stage.getByRole('button', { name: '新建定时任务', exact: true }).click();
      await stage.getByLabel('任务名称', { exact: true }).fill('每日巡检');
      await stage.getByLabel('5 段 Cron 表达式', { exact: true }).fill('0 9 * * 1-5');
      await stage.getByLabel('任务提示词', { exact: true }).fill('检查仓库构建状态与未决风险');
      await stage.getByRole('button', { name: '保存任务', exact: true }).click();

      await expect(stage.getByText('已创建定时任务。')).toBeVisible();
      await expect(stage.getByRole('heading', { name: '每日巡检', exact: true })).toBeVisible();
      const tasksFile = path.join(home, '.kapibala/cron/tasks.json');
      expect(fs.existsSync(tasksFile)).toBe(true);

      // 启停切换
      await stage.getByRole('button', { name: '暂停', exact: true }).click();
      await expect(stage.getByRole('button', { name: '启用', exact: true })).toBeVisible();

      // 立即试跑并在运行收件箱中出现 manual 记录
      await stage.getByRole('button', { name: '立即试跑', exact: true }).click();
      await expect(stage.getByText('已触发「每日巡检」立即试跑。')).toBeVisible();
      await expect(stage.getByText('立即试跑').nth(1)).toBeVisible();

      // 沙箱状态 RPC 可正常返回后端类型与可用性探测结果
      const sandboxStatus = await page.evaluate(() => {
        if (!window.kapibala.sandbox) throw new Error('sandbox bridge missing');
        return window.kapibala.sandbox.status();
      });
      expect(typeof sandboxStatus.available).toBe('boolean');
      expect(['seatbelt', 'bwrap', 'windows-mxc', 'none']).toContain(sandboxStatus.kind);

      // 删除任务回到空态（AutomationsStage 触发原生 confirm 确认框，E2E 需显式接受）
      page.once('dialog', (dialog) => void dialog.accept());
      await stage.getByRole('button', { name: '删除任务', exact: true }).click();
      await expect(stage.getByText('暂无定时任务', { exact: true })).toBeVisible();
      expect(pageErrors).toEqual([]);
    });

    test('MCP 设置页为 HTTP 远程服务渲染 OAuth 登录与退出登录按钮', async () => {
      await page.getByRole('button', { name: '打开设置', exact: true }).click();
      await page.getByRole('tab', { name: 'MCP 服务', exact: true }).click();

      await page.getByRole('button', { name: '新增服务器', exact: true }).click();
      await page.getByLabel('名称', { exact: true }).fill('remote-oauth');
      await page.getByLabel('传输类型', { exact: true }).click();
      await page.getByRole('option', { name: 'HTTP（远程端点）', exact: true }).click();
      await page.getByLabel('端点 URL', { exact: true }).fill('https://mcp.example.com/mcp');
      await page.getByRole('button', { name: '保存', exact: true }).click();

      const loginBtn = page.getByRole('button', { name: 'OAuth 登录 remote-oauth', exact: true });
      const logoutBtn = page.getByRole('button', { name: '退出登录 remote-oauth', exact: true });
      await expect(loginBtn).toBeVisible();
      await expect(logoutBtn).toBeVisible();

      // 触发退出登录并确认 OAuth 状态 RPC 可用且无未捕获异常
      await logoutBtn.click();
      const status = await page.evaluate(() => {
        if (!window.kapibala.mcpOAuth) throw new Error('mcpOAuth bridge missing');
        return window.kapibala.mcpOAuth.status({
          serverKey: 'remote-oauth',
          endpointUrl: 'https://mcp.example.com/mcp',
        });
      });
      expect(status.state).toBe('needs_auth');
      expect(pageErrors).toEqual([]);
    });
  });
