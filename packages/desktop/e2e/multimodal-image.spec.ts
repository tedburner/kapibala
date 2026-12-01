/// <reference path="../src/renderer/global.d.ts" />
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { type ElectronApplication, _electron as electron, expect, test } from '@playwright/test';
import { desktopLaunchEnv } from '../scripts/launch-env.mjs';

const entry = path.resolve('.');

/** 构造可被浏览器与魔数解析器共同识别的最小合法 1×1 PNG 像素图。 */
const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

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

test('多模态图片输入闭环：选图/粘贴挂载缩略图胶囊、非视觉模型琥珀色提示一键切模型并随消息发送展示', async () => {
  const rawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-e2e-multimodal-'));
  const home = fs.realpathSync.native(rawHome);
  const userData = path.join(home, 'desktop-state');
  const sampleImagePath = path.join(home, 'sample-ui.png');
  fs.writeFileSync(sampleImagePath, VALID_1X1_PNG);

  let receivedImageUrl = '';
  const modelServer = http.createServer(async (request, response) => {
    let rawBody = '';
    for await (const chunk of request) rawBody += String(chunk);
    try {
      const parsed = JSON.parse(rawBody) as {
        messages?: Array<{
          role: string;
          content?: string | Array<{ type: string; image_url?: { url: string } }>;
        }>;
      };
      for (const msg of parsed.messages ?? []) {
        if (Array.isArray(msg.content)) {
          const imgPart = msg.content.find((p) => p.type === 'image_url');
          if (imgPart?.image_url?.url) receivedImageUrl = imgPart.image_url.url;
        }
      }
    } catch {
      /* ignore */
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(
      `data: ${JSON.stringify({
        id: 'mm-e2e-1',
        choices: [
          {
            index: 0,
            delta: {
              content: receivedImageUrl ? '已收到并解析你发送的 PNG 图片。' : '未检测到图片负载。',
            },
            finish_reason: null,
          },
        ],
      })}\n\ndata: ${JSON.stringify({
        id: 'mm-e2e-1',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110 },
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
          id: 'deepseek-flash',
          name: 'DeepSeek Flash',
          provider: 'openai-compatible',
          modelName: 'deepseek-chat',
          baseURL: `http://127.0.0.1:${modelPort}/v1`,
          apiKeyEnv: 'KPBL_MM_E2E_KEY',
          apiKey: 'test-only-mm-key',
          contextWindow: 64000,
          supportsVision: false,
        },
        {
          id: 'vision-e2e-fixture',
          name: '视觉测试模型',
          provider: 'openai-compatible',
          modelName: 'vision-e2e',
          baseURL: `http://127.0.0.1:${modelPort}/v1`,
          apiKeyEnv: 'KPBL_MM_E2E_KEY',
          apiKey: 'test-only-mm-key',
          contextWindow: 64000,
          supportsVision: true,
        },
      ],
      defaultModel: 'deepseek-flash',
      permissionMode: 'Auto',
    }),
  );

  const app = await electron.launch({ args: [entry], env: environment(home, userData) });
  try {
    const page = await firstWindow(app);
    const composer = page.getByRole('textbox', { name: '发送消息' });
    await expect(composer).toBeEnabled();

    // 1. 通过隐藏文件选择器挂载合法 PNG
    const fileInput = page.locator('input[type="file"][accept*="image/png"]');
    await fileInput.setInputFiles(sampleImagePath);

    const chip = page.getByTestId('composer-image-chip');
    await expect(chip).toBeVisible({ timeout: 10_000 });
    await expect(chip).toContainText('sample-ui.png');
    await expect(chip).toContainText('1×1');

    // 2. 当前默认模型 deepseek-flash 不支持视觉，应呈现非阻断琥珀色提示条并支持一键切视觉模型
    const banner = page.getByTestId('composer-non-vision-banner');
    await expect(banner).toBeVisible();
    await banner.getByRole('button', { name: /切换到 视觉测试模型/ }).click();
    await expect(banner).toHaveCount(0);

    // 3. 输入文本并发送，校验模型收到真实 image_url 且会话气泡呈现图片缩略图
    await composer.fill('请描述这张图');
    await page.getByRole('button', { name: '发送', exact: true }).click();

    await expect(page.getByText('已收到并解析你发送的 PNG 图片。')).toBeVisible({
      timeout: 15_000,
    });
    expect(receivedImageUrl.startsWith('data:image/png;base64,')).toBe(true);

    const userArticle = page.getByRole('article', { name: '你的消息' });
    await expect(
      userArticle.getByRole('button', { name: /放大预览图片 sample-ui\.png/ }),
    ).toBeVisible();
  } finally {
    await stop(app);
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    fs.rmSync(rawHome, { recursive: true, force: true });
  }
});
