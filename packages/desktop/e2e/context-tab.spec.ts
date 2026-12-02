/// <reference path="../src/renderer/global.d.ts" />
import fs from 'node:fs';
import http from 'node:http';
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

test('右侧工作台「上下文」标签与状态条胶囊：8 维 Token 构成、缓存命中成本账本、DNA 模式切换与 Ctrl+6 快捷键', async () => {
  const rawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-e2e-ctx-tab-'));
  const home = fs.realpathSync.native(rawHome);
  const userData = path.join(home, 'desktop-state');

  const modelServer = http.createServer(async (request, response) => {
    for await (const _chunk of request) {
      // 消费请求体，确保连接干净结束
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(
      `data: ${JSON.stringify({
        id: 'ctx-1',
        choices: [
          {
            index: 0,
            delta: { content: '已完成上下文与缓存命中对账验证。' },
            finish_reason: null,
          },
        ],
      })}\n\ndata: ${JSON.stringify({
        id: 'ctx-1',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 2400,
          completion_tokens: 180,
          total_tokens: 2580,
          prompt_tokens_details: { cached_tokens: 1800 },
        },
      })}\n\ndata: [DONE]\n\n`,
    );
  });

  await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
  const modelPort = (modelServer.address() as { port: number }).port;

  fs.mkdirSync(path.join(home, '.kapibala'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.kapibala', 'settings.json'),
    JSON.stringify({
      profiles: [
        {
          id: 'ctx-fixture',
          name: '上下文对账模型',
          provider: 'openai-compatible',
          modelName: 'ctx-fixture',
          baseURL: `http://127.0.0.1:${modelPort}/v1`,
          apiKeyEnv: 'KPBL_CTX_FIXTURE_KEY',
          apiKey: 'test-only-ctx-credential',
          contextWindow: 64000,
          supportsVision: true,
          pricing: {
            currency: 'CNY',
            inputPerMillion: 2,
            outputPerMillion: 8,
            cacheReadPerMillion: 0.5,
          },
        },
      ],
      defaultModel: 'ctx-fixture',
    }),
  );

  const app = await electron.launch({ args: [entry], env: environment(home, userData) });
  try {
    const page = await firstWindow(app);
    const composer = page.getByRole('textbox', { name: '发送消息' });
    await expect(composer).toBeEnabled();

    await composer.fill('请核验当前会话的上下文解剖与缓存账本');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByText('已完成上下文与缓存命中对账验证。')).toBeVisible({
      timeout: 15_000,
    });

    // 1. 点击底部状态条的上下文胶囊，直接打开右侧工作台第 6 标签「上下文」
    const openContextPill = page.getByRole('button', { name: '打开上下文解剖标签页', exact: true });
    await expect(openContextPill).toBeVisible({ timeout: 10_000 });
    await openContextPill.click();

    const workbench = page.getByRole('complementary', { name: '工作台面板', exact: true });
    await expect(workbench).toBeVisible();
    await expect(workbench.getByRole('tab', { name: '上下文', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // 2. 核验五大核心卡片、模型视觉徽标、缓存命中徽标与编队总计
    await expect(
      workbench.getByRole('region', { name: '会话统计与编队账本', exact: true }),
    ).toBeVisible({ timeout: 10_000 });
    await expect(
      workbench.getByRole('region', { name: 'Token 构成统计', exact: true }),
    ).toBeVisible();
    await expect(
      workbench.getByRole('region', { name: '执行耗时统计', exact: true }),
    ).toBeVisible();
    await expect(
      workbench.getByRole('region', { name: '当前上下文窗口占用', exact: true }),
    ).toBeVisible();
    await expect(workbench.getByText('支持视觉', { exact: true })).toBeVisible();
    await expect(workbench.getByText('缓存 75%').first()).toBeVisible();

    // 3. 切换趋势粒度与浏览器「DNA 模式」
    const browserCard = workbench.getByRole('region', { name: '上下文内容浏览器', exact: true });
    await expect(browserCard).toBeVisible();
    await browserCard
      .getByRole('radiogroup', { name: '浏览视图模式', exact: true })
      .getByRole('radio', { name: 'DNA 模式', exact: true })
      .click();
    await expect(browserCard.getByText('用户消息').first()).toBeVisible();

    // 4. 关闭工作台后通过 Ctrl+6 / Cmd+6 快捷键直达第 6 槽位「上下文」
    await workbench.getByRole('button', { name: '关闭工作台', exact: true }).click();
    await expect(workbench).toHaveCount(0);

    await page.getByRole('main').click({ position: { x: 24, y: 24 } });
    await page.keyboard.press('ControlOrMeta+6');
    await expect(workbench).toBeVisible();
    await expect(workbench.getByRole('tab', { name: '上下文', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  } finally {
    await stop(app);
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    fs.rmSync(rawHome, { recursive: true, force: true });
  }
});
