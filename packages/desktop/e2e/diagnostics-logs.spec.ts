/// <reference path="../src/renderer/global.d.ts" />
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ElectronApplication, _electron as electron, expect, test } from '@playwright/test';
import { desktopLaunchEnv } from '../scripts/launch-env.mjs';

const entry = path.resolve('.');

function environment(home: string, userData: string, exportPath: string): Record<string, string> {
  return desktopLaunchEnv(process.env, {
    KPBL_DESKTOP_E2E: '1',
    KPBL_DESKTOP_HOME: home,
    KPBL_DESKTOP_USER_DATA: userData,
    KPBL_DESKTOP_E2E_EXPORT_PATH: exportPath,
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

test('诊断监控台展示三进程运行与安全审计日志、支持多维过滤展开与脱敏诊断包导出', async () => {
  const rawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-electron-diag-logs-'));
  const home = fs.realpathSync.native(rawHome);
  const userData = path.join(home, 'desktop-state');
  const exportPath = path.join(home, 'bundle-export.json');
  const todayTag = new Date().toISOString().slice(0, 10);

  const logsDir = path.join(home, '.kapibala', 'logs');
  const auditDir = path.join(home, '.kapibala', 'audit');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(auditDir, { recursive: true });

  fs.writeFileSync(
    path.join(home, '.kapibala', 'settings.json'),
    JSON.stringify({
      profiles: [
        {
          id: 'fixture',
          name: '离线诊断模型',
          provider: 'openai-compatible',
          modelName: 'fixture',
          baseURL: 'http://127.0.0.1:1/v1',
          apiKeyEnv: 'FIXTURE_KEY',
          apiKey: 'test-only-diag-credential',
          contextWindow: 32000,
        },
      ],
      defaultModel: 'fixture',
    }),
  );

  fs.writeFileSync(
    path.join(logsDir, `operation-${todayTag}-001.jsonl`),
    `${[
      JSON.stringify({
        schemaVersion: 1,
        timestamp: `${todayTag}T08:00:01.000Z`,
        level: 'info',
        channel: 'operation',
        domain: 'core.session',
        process: 'cli',
        event: 'session.seeded_info',
        sessionId: 'sess-e2e-info',
        fields: { status: 'ready' },
      }),
      JSON.stringify({
        schemaVersion: 1,
        timestamp: `${todayTag}T08:00:02.000Z`,
        level: 'warn',
        channel: 'operation',
        domain: 'host.checkpoint',
        process: 'agent-host',
        event: 'checkpoint.slow_disk_tripped',
        sessionId: 'sess-e2e-ckpt',
        fields: { probeMs: 5240 },
      }),
    ].join('\n')}\n`,
  );

  fs.writeFileSync(
    path.join(auditDir, `audit-${todayTag}-001.jsonl`),
    `${JSON.stringify({
      schemaVersion: 1,
      timestamp: `${todayTag}T08:00:03.000Z`,
      level: 'info',
      channel: 'audit',
      domain: 'host.external',
      process: 'agent-host',
      event: 'external.approval_decided',
      sessionId: 'sess-e2e-ext',
      fields: { harnessId: 'claude-code', decision: 'allow' },
    })}\n`,
  );

  const app = await electron.launch({
    args: [entry],
    env: environment(home, userData, exportPath),
  });
  try {
    const page = await firstWindow(app);
    await page.getByRole('button', { name: '打开设置' }).click();
    const settingsStage = page.getByRole('region', { name: '设置中心', exact: true });
    await expect(settingsStage).toBeVisible();

    await settingsStage.getByRole('tab', { name: '诊断', exact: true }).click();
    await expect(page.getByText('系统运行与安全审计日志', { exact: true })).toBeVisible();

    const logList = page.getByLabel('系统日志记录列表');
    await expect(logList).toBeVisible();
    await expect(logList.getByText('checkpoint.slow_disk_tripped')).toBeVisible();
    await expect(logList.getByText('external.approval_decided')).toBeVisible();
    await expect(logList.getByText('main.host_spawned')).toBeVisible();

    // 1. 切换至「审计」通道：仅保留安全审计记录
    const channelGroup = page.getByRole('radiogroup', { name: '日志通道筛选', exact: true });
    await channelGroup.getByRole('radio', { name: '审计', exact: true }).click();
    await expect(logList.getByText('external.approval_decided')).toBeVisible();
    await expect(logList.getByText('checkpoint.slow_disk_tripped')).toHaveCount(0);

    // 2. 切回「全部」通道并启用「告警与错误」级别过滤：过滤掉普通 info 事件
    await channelGroup.getByRole('radio', { name: '全部', exact: true }).click();
    const levelGroup = page.getByRole('radiogroup', { name: '日志级别筛选', exact: true });
    await levelGroup.getByRole('radio', { name: '告警与错误', exact: true }).click();
    await expect(logList.getByText('checkpoint.slow_disk_tripped')).toBeVisible();
    await expect(logList.getByText('session.seeded_info')).toHaveCount(0);

    // 3. 点击日志行展开检视结构化标量字段与关联追踪 ID
    await logList.getByRole('button', { name: /checkpoint\.slow_disk_tripped/ }).click();
    await expect(logList.getByText('sess-e2e-ckpt')).toBeVisible();
    await expect(logList.getByText('5240')).toBeVisible();

    // 4. 导出脱敏诊断包并核验文件落盘与零密钥/零裸路径不变量
    await page.getByRole('button', { name: '导出脱敏诊断包', exact: true }).click();
    await expect.poll(() => fs.existsSync(exportPath)).toBe(true);
    const rawBundle = fs.readFileSync(exportPath, 'utf8');
    const parsedBundle = JSON.parse(rawBundle) as {
      schemaVersion: number;
      recentIssues: Array<{ event: string }>;
      recentAudit: Array<{ event: string }>;
    };
    expect(parsedBundle.schemaVersion).toBe(1);
    expect(parsedBundle.recentIssues.some((e) => e.event === 'checkpoint.slow_disk_tripped')).toBe(
      true,
    );
    expect(parsedBundle.recentAudit.some((e) => e.event === 'external.approval_decided')).toBe(
      true,
    );
    expect(rawBundle).not.toContain('test-only-diag-credential');
    expect(rawBundle).not.toContain(home);

    await stop(app);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});
