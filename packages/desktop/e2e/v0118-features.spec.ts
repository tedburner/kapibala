/// <reference path="../src/renderer/global.d.ts" />
import path from 'node:path';
import { firstWindow, launchDesktop } from './desktop-app.js';
import {
  createIsolatedHome,
  desktopEnvironment,
  startLocalServer,
  stopDesktop,
  writeSettings,
} from './support/desktop.js';
import { expect, test } from './support/test.js';

const entry = path.resolve('.');

test('v0.1.18：Auto-Review 开关持久化、GTD 账本持久化与内嵌 CDP 浏览器回环导航及 SSRF 拦截', async () => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-electron-v0118-');
  writeSettings(home, {
    profiles: [
      {
        id: 'fixture',
        name: '离线测试模型',
        provider: 'openai-compatible',
        modelName: 'fixture',
        baseURL: 'http://127.0.0.1:1/v1',
        apiKeyEnv: 'FIXTURE_KEY',
        apiKey: 'test-only-v0118-cred',
        contextWindow: 32000,
      },
    ],
    defaultModel: 'fixture',
  });

  const server = await startLocalServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><head><title>KPBL_CDP_E2E</title></head><body><h1>CDP_OK</h1><script>console.error("KPBL_CDP_TEST_ERR");</script></body></html>',
    );
  });

  const app = await launchDesktop({
    args: [entry],
    env: desktopEnvironment(home, userData),
  });
  try {
    const page = await firstWindow(app);
    await page.waitForFunction(() =>
      Boolean(window.kapibala?.browser && window.kapibala?.gtd && window.kapibala?.autoReview),
    );

    // 1. Auto-Review 配置读写持久化
    const arSet = await page.evaluate(() =>
      window.kapibala!.autoReview!.setConfig({ enabled: true, advisorModelId: 'fixture' }),
    );
    expect(arSet).toEqual({ enabled: true, advisorModelId: 'fixture' });
    const arGet = await page.evaluate(() => window.kapibala!.autoReview!.getConfig());
    expect(arGet).toEqual({ enabled: true, advisorModelId: 'fixture' });

    // 2. GTD 稀疏账本持久化
    const now = Date.now();
    await page.evaluate(
      (ts) => window.kapibala!.gtd!.patch({ sessionId: 'sess-e2e-1', settledAt: ts }),
      now,
    );
    const gtdState = await page.evaluate(() => window.kapibala!.gtd!.getState());
    expect(gtdState.sessions['sess-e2e-1']?.settledAt).toBe(now);

    // 3. 内嵌 CDP 浏览器：允许本机回环并采集 Console 报错，拦截云元数据 SSRF
    const blocked = await page.evaluate(() =>
      window.kapibala!.browser!.open({ url: 'http://169.254.169.254/latest/meta-data' }),
    );
    expect(blocked.blockedReason).toBeTruthy();

    const opened = await page.evaluate(
      (url) =>
        window.kapibala!.browser!.open({
          url,
          bounds: { x: 0, y: 0, width: 320, height: 240, visible: false },
        }),
      `${server.baseURL}/`,
    );
    expect(opened.open).toBe(true);
    expect(opened.blockedReason).toBeUndefined();

    await expect
      .poll(
        async () => {
          const diag = await page.evaluate(() => window.kapibala!.browser!.getDiagnostics());
          return diag.console.some((c) => c.text.includes('KPBL_CDP_TEST_ERR'));
        },
        { timeout: 10_000 },
      )
      .toBe(true);

    await page.evaluate(() => window.kapibala!.browser!.close());
  } finally {
    await stopDesktop(app);
    await server.close();
    dispose();
  }
});
