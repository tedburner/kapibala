/// <reference path="../src/renderer/global.d.ts" />
import fs from 'node:fs';
import path from 'node:path';
import { firstWindow, launchDesktop } from './desktop-app.js';
import {
  createIsolatedHome,
  desktopEnvironment,
  startLocalServer,
  stopDesktop,
  writeSettings,
} from './support/desktop.js';
import { replyText, replyToolCalls } from './support/sse.js';
import { expect, test } from './support/test.js';

const entry = path.resolve('.');

test('v0.1.18：守卫与分诊持久化、CDP 遮挡与导航隔离、模型截图与人工交互、Steer 及分屏切换', async () => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-electron-v0118-');
  let turn = 0;
  let offered: string[] = [];
  let picture = false;
  let steered = false;
  const model = await startLocalServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    offered = (parsed.tools ?? [])
      .map((tool: { function: { name: string } }) => tool.function.name)
      .filter((name: string) => name.startsWith('browser_'));
    if (body.includes('data:image/png;base64,') && body.includes('image_url')) picture = true;
    turn++;
    if (turn === 4) steered = body.includes('只保留关键结果');
    if (turn === 2)
      return replyToolCalls(res, { id: 'browser-shot', name: 'browser_screenshot', arguments: {} });
    if (turn === 3)
      return replyToolCalls(res, {
        id: 'browser-input',
        name: 'browser_interact',
        arguments: { kind: 'fill', selector: '#note', value: 'app-e2e' },
      });
    replyText(
      res,
      turn === 1 ? '浏览器会话已就绪' : turn === 4 ? '已收到页面信息' : '另一会话消息',
    );
  });
  writeSettings(home, {
    permissionMode: 'Auto',
    profiles: [
      {
        id: 'fixture',
        name: '离线测试模型',
        provider: 'openai-compatible',
        modelName: 'fixture',
        baseURL: `${model.baseURL}/v1`,
        supportsVision: true,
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
      '<!doctype html><html><head><title>KPBL_CDP_E2E</title></head><body><h1>CDP_OK</h1><input id="note" oninput="console.error(this.value)"/><script>console.error("KPBL_CDP_TEST_ERR");</script></body></html>',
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

    const send = async (text: string) => {
      await page.getByRole('textbox', { name: '发送消息' }).fill(text);
      await page.getByRole('button', { name: '发送', exact: true }).click();
    };
    await send('建立浏览器测试会话');
    await expect(page.getByText('浏览器会话已就绪', { exact: true })).toBeVisible();
    const key = await page.evaluate(async () => {
      const { items } = await window.kapibala.session.runtimeSubscribe(crypto.randomUUID());
      const item = items[0]!;
      return ['native', item.workspaceId, item.conversationId].join(':');
    });
    await page.evaluate(() => window.kapibala.browser!.close());
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900));
    const workbench = page.getByRole('complementary', { name: '工作台面板' });
    if (!(await workbench.isVisible()))
      await page.getByRole('button', { name: '展开或收起工作台', exact: true }).click();
    const files = workbench.getByRole('tab', { name: '文件', exact: true });
    if (await files.isVisible()) await files.click();
    else {
      await workbench.getByRole('button', { name: '新建工作台标签', exact: true }).click();
      await workbench.getByRole('menuitem', { name: '打开文件', exact: true }).click();
    }
    await workbench.getByRole('button', { name: '打开本地服务', exact: true }).click();
    await workbench.getByRole('textbox', { name: '本地服务或网页地址' }).fill(server.baseURL);
    await workbench.getByRole('button', { name: '前往', exact: true }).click();
    await page.getByTestId('toggle-cdp-browser-mode').click();
    await expect(page.getByRole('button', { name: '截图插入输入框' })).toBeEnabled();
    await expect
      .poll(() => page.evaluate(async () => (await window.kapibala.browser!.getState()).title))
      .toBe('KPBL_CDP_E2E');
    const viewVisible = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].contentView.children.some(
          (v) => v.getVisible() && v.getBounds().width > 0,
        ),
      );
    await expect.poll(viewVisible).toBe(true);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
    await expect.poll(viewVisible).toBe(false);
    await page.keyboard.press('Escape');
    await expect.poll(viewVisible).toBe(true);
    await send('截取页面并填写测试内容');
    await expect.poll(() => offered.length).toBe(6);
    await expect(page.getByRole('button', { name: '批准一次', exact: true })).toBeVisible();
    expect(picture).toBe(true);
    const composer = page.getByRole('textbox', { name: '发送消息' });
    await composer.fill('只保留关键结果');
    await composer.press('Enter');
    const steer = page.getByRole('button', { name: 'Steer', exact: true });
    await steer.click();
    await expect(steer).toBeDisabled();
    await page.getByRole('button', { name: '批准一次', exact: true }).click();
    await expect(page.getByText('已收到页面信息', { exact: true })).toBeVisible();
    expect(steered).toBe(true);
    await expect(steer).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(async () =>
          (await window.kapibala.browser!.getDiagnostics()).console.some((c) =>
            c.text.includes('app-e2e'),
          ),
        ),
      )
      .toBe(true);
    await page.getByRole('button', { name: '截图插入输入框' }).click();
    await expect(page.getByTestId('composer-image-chip')).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const events = await window.kapibala.diagnostics.queryLogs({
            channel: 'audit',
            domain: 'desktop.browser',
          });
          return (
            events.some((e) => e.event === 'browser.navigation_blocked' && e.fields?.reason) &&
            events.some((e) => e.fields?.browserAction === 'screenshot' && e.fields.ok === true)
          );
        }),
      )
      .toBe(true);
    await page.evaluate(
      (url) => window.kapibala.browser!.navigate({ url }),
      `${server.baseURL}/clean`,
    );
    const clean = await page.evaluate(() => window.kapibala.browser!.getDiagnostics());
    expect(clean.console.some((c) => c.text.includes('app-e2e'))).toBe(false);
    await page.getByRole('button', { name: '关闭内嵌浏览器' }).click();
    await workbench.getByRole('button', { name: '关闭工作台' }).click();
    await page.getByRole('button', { name: '新建对话', exact: true }).first().click();
    await send('创建分屏另一栏');
    await expect(page.getByText('另一会话消息', { exact: true })).toBeVisible();
    expect(offered).toEqual([]);
    await page.evaluate(
      (sessionKey) =>
        window.dispatchEvent(new CustomEvent('kpbl:open-split-session', { detail: sessionKey })),
      key,
    );
    const preview = page.getByTestId('split-pane-secondary');
    await expect(preview).toContainText('已收到页面信息');
    await preview.getByText(/已收到页面信息/).click();
    await expect(preview).toContainText('另一会话消息');
    await page.getByRole('button', { name: '关闭分屏' }).click();
    await expect(preview).toHaveCount(0);

    // 在隔离 home 中让账本原子替换失败，确认结清回执、撤销和错误提示始终一致。
    await page.getByText('收件箱', { exact: true }).first().click();
    const sidebar = page.getByTestId('gtd-sidebar-view');
    const row = sidebar.locator('[data-gtd-bucket] > div').first();
    const settle = row.getByRole('button', { name: '结清', exact: true });
    const saved = sidebar.locator('output');
    const failure = page.getByText('收件箱更改未保存，请重试', { exact: true });
    const ledger = path.join(home, '.kapibala', 'gtd-ledger.json');
    const backup = `${ledger}.bak`;
    await row.hover();
    fs.renameSync(ledger, backup);
    fs.mkdirSync(ledger);
    await settle.click();
    await expect(failure).toBeVisible();
    // 错误提示已出现，此时立即检查，避免撤销窗口自动到期掩盖误报。
    expect(await saved.count()).toBe(0);
    fs.renameSync(ledger, `${ledger}.blocked`);
    fs.renameSync(backup, ledger);
    await row.hover();
    await settle.click();
    await expect(saved).toContainText('已结清');
    await expect(failure).toHaveCount(0);
    await saved.getByRole('button', { name: '撤销' }).click();
    await expect(sidebar.locator('[data-gtd-bucket="settled"]')).toHaveCount(0);
  } finally {
    await stopDesktop(app);
    await server.close();
    await model.close();
    dispose();
  }
});
