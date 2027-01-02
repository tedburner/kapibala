/// <reference path="../src/renderer/global.d.ts" />
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionManager } from '@kiturone/kapibala';
import type { TestInfo } from '@playwright/test';
import { captureClipboard, firstWindow, launchDesktop } from './desktop-app.js';
import {
  createIsolatedHome,
  desktopEnvironment,
  startLocalServer,
  stopDesktop,
  testArtifacts,
  writeSettings,
} from './support/desktop.js';
import { replyText, replyToolCalls, sseChunk } from './support/sse.js';
import { expect, test } from './support/test.js';

const entry = path.resolve('.');

type DesktopFixtureApp = Awaited<ReturnType<typeof launchDesktop>>;
type DesktopFixturePage = Awaited<ReturnType<typeof firstWindow>>;

interface DefaultSpaceFixture {
  app: DesktopFixtureApp;
  page: DesktopFixturePage;
  home: string;
  userData: string;
  artifacts: string;
  requests: unknown[];
  errors: string[];
  /** 取消流断言用计数：夹具服务器在连接 close 时递增。 */
  cancelled: { count: number };
  send: (text: string) => Promise<void>;
  approve: () => Promise<void>;
  close: () => Promise<void>;
}

/**
 * 默认空间真实窗口夹具：隔离 home、本地 OpenAI 兼容 SSE 桩、落盘设置与页面错误采集。
 *
 * 前置约束：仅用于默认空间系列用例；取消流通过响应 close 计数验证，不依赖固定延时。
 * 失败边界：启动或首个窗口失败时直接抛出，此时尚未返回 close()，由 Playwright 结束进程清理；
 * 用例内始终在 finally 中调用 close() 释放 Electron、本地 HTTP 服务器与临时目录。
 */
async function launchDefaultSpaceFixture(
  prefix: string,
  testInfo: TestInfo,
  defaultModel: 'fixture' | 'unconfigured-fixture',
): Promise<DefaultSpaceFixture> {
  const artifacts = testArtifacts(testInfo);
  const { home, userData, dispose } = createIsolatedHome(prefix);
  const requests: unknown[] = [];
  const cancelled = { count: 0 };
  execFileSync('git', ['init', '--quiet', home]);
  const server = await startLocalServer(async (request, response) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = JSON.parse(data);
    requests.push(body);
    const input =
      [...body.messages].reverse().find((message: { role: string }) => message.role === 'user')
        ?.content ?? '';
    const serialized = JSON.stringify(input);
    if (serialized.includes('cancel-stream')) {
      sseChunk(response, { content: '等待取消。' }, { id: 'fixture' });
      response.on('close', () => {
        cancelled.count++;
      });
      return;
    }
    if (serialized.includes('html-proof') && body.messages.at(-1)?.role !== 'tool') {
      replyToolCalls(
        response,
        {
          id: `call-${requests.length}`,
          name: 'write_file',
          arguments: {
            path: 'preview.html',
            content:
              '<!doctype html><html><body><script>document.body.textContent="preview-ran";</script></body></html>',
          },
        },
        { id: 'fixture' },
      );
      return;
    }
    if (serialized.includes('write-proof') && body.messages.at(-1)?.role !== 'tool') {
      replyToolCalls(
        response,
        {
          id: `call-${requests.length}`,
          name: 'write_file',
          arguments: {
            path: serialized.includes('pending') ? 'pending-proof.txt' : 'proof.txt',
            content: 'electron-tool-proof',
          },
        },
        { id: 'fixture' },
      );
      return;
    }
    if (serialized.includes('image-proof') && body.messages.at(-1)?.role !== 'tool') {
      replyToolCalls(
        response,
        {
          id: `call-${requests.length}`,
          name: 'write_file',
          arguments: { path: 'preview-demo.png', content: 'not-a-real-png' },
        },
        { id: 'fixture' },
      );
      return;
    }
    if (/md-file-proof|svg-file-proof/.test(serialized)) {
      const svg = serialized.includes('svg-file-proof');
      const file = svg ? 'diagram.svg' : 'guide.md';
      const content = svg
        ? '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="16"><rect width="32" height="16"/></svg>'
        : '# 统一预览 Markdown';
      if (body.messages.at(-1)?.role === 'tool') {
        replyText(response, `已写入 \`${file}\`。`, { id: 'fixture' });
      } else {
        replyToolCalls(
          response,
          {
            id: `call-${file}-preview`,
            name: 'write_file',
            arguments: { path: file, content },
          },
          { id: 'fixture' },
        );
      }
      return;
    }
    if (serialized.includes('markdown-proof')) {
      replyText(
        response,
        '这是**重点**内容，图片如下：\n\n![示意图](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR4nGOwbvpGFcQwatCoQaMGjRo0atCoQQNvEABPRNLupSafpAAAAABJRU5ErkJggg==)',
        { id: 'fixture' },
      );
      return;
    }
    replyText(response, '本地链路验证完成。', { id: 'fixture' });
  });
  writeSettings(home, {
    profiles: [
      {
        id: 'unconfigured-fixture',
        name: '未配置的验收模型',
        provider: 'openai-compatible',
        modelName: 'unconfigured',
        baseURL: 'http://localhost:1/v1',
        apiKeyEnv: 'KPBL_MISSING_FIXTURE_KEY',
        contextWindow: 32000,
      },
      {
        id: 'fixture',
        name: '本地验收模型',
        provider: 'openai-compatible',
        modelName: 'fixture',
        baseURL: `${server.baseURL}/v1`,
        apiKeyEnv: 'KPBL_FIXTURE_KEY',
        apiKey: 'test-only-local-credential',
        contextWindow: 32000,
      },
    ],
    defaultModel,
  });
  const app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
  const page = await firstWindow(app);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const send = async (text: string) => {
    await page.getByRole('textbox', { name: '发送消息' }).fill(text);
    await page.getByRole('button', { name: '发送', exact: true }).click();
  };
  const approve = async () => {
    // UI 2.0 内联非阻断审批叠卡（region[name="待处理审批"]），批准后自动卸载。
    const queue = page.getByRole('region', { name: '待处理审批', exact: true });
    await expect(queue).toBeVisible();
    await expect(page.getByText(/等待人工审批确认/)).toBeVisible();
    await queue.getByRole('button', { name: '批准一次', exact: true }).click();
    await expect(queue).toBeHidden();
  };
  return {
    app,
    page,
    home,
    userData,
    artifacts,
    requests,
    errors,
    cancelled,
    send,
    approve,
    close: async () => {
      await app.close().catch(() => {});
      await server.close();
      dispose();
    },
  };
}

/**
 * 在隔离 home 中创建并信任「API 项目」，切到该项目并打开一个新会话。
 *
 * 前置约束：调用方已完成夹具启动且停留在新建对话启动台；目录由本函数创建并 git init。
 * 返回项目绝对路径，供产物落盘与审批断言复用。
 */
async function openApiProjectSession(fixture: DefaultSpaceFixture): Promise<string> {
  const project = path.join(fixture.home, 'project');
  fs.mkdirSync(project);
  execFileSync('git', ['init', '--quiet', project]);
  await fixture.app.evaluate(({ dialog }, selection) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selection] });
  }, project);
  await fixture.page.getByRole('button', { name: /会话空间：|选择空间/ }).click();
  await fixture.page.getByRole('menuitem', { name: '新建项目' }).click();
  const creation = fixture.page.getByRole('dialog', { name: '创建项目', exact: true });
  await creation.getByRole('textbox', { name: '项目名称', exact: true }).fill('API 项目');
  await creation.getByRole('button', { name: '选择文件夹', exact: true }).click();
  await creation.getByRole('button', { name: '创建项目', exact: true }).click();
  await fixture.page
    .getByRole('dialog', { name: '信任此文件夹吗？', exact: true })
    .getByRole('button', { name: '信任文件夹并创建', exact: true })
    .click();
  await expect(creation).toBeHidden();
  await expect(fixture.page.getByRole('button', { name: 'API 项目', exact: true })).toBeVisible();
  await expect(
    fixture.page.getByRole('button', { name: '在 API 项目 中新建对话', exact: true }),
  ).toBeVisible();
  await fixture.page.getByRole('button', { name: '新建对话', exact: true }).last().click();
  return project;
}

// biome-ignore lint/correctness/noEmptyPattern: Playwright 要求首参为对象解构，用例输出目录经第二参 testInfo 读取
test('隔离默认空间的真实窗口、发送与清理', async ({}, testInfo) => {
  const fixture = await launchDefaultSpaceFixture(
    'kpbl-electron-',
    testInfo,
    'unconfigured-fixture',
  );
  const { app, page, home, userData, artifacts, requests, errors, cancelled, send, approve } =
    fixture;
  try {
    expect(
      await page
        .evaluate(() => window.kapibala.app.getInfo())
        .then((info) => ({ name: info.name, version: info.version, testBuild: info.testBuild })),
    ).toEqual({
      name: 'Kapibala',
      version: JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version,
      testBuild: true,
    });
    // 默认空间默认信任：首屏输入框直接可用，发送即创建会话，不出现中间确认。
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();
    // 默认模型未配置密钥时，展示的回退模型必须真实用于首个请求。
    await page.getByRole('button', { name: /新对话模型/ }).click();
    const pickerSearch = page.getByRole('searchbox', { name: '搜索代理或模型' });
    await expect(pickerSearch).toBeFocused();
    await page
      .getByRole('navigation', { name: '按代理浏览' })
      .getByRole('button', { name: 'Kapibala', exact: true })
      .click();
    await expect(page.getByRole('option', { name: /本地验收模型/ })).toBeVisible();
    await pickerSearch.fill('unconfigured');
    await expect(page.getByText('没有匹配的代理或模型')).toBeVisible();
    await expect(page.getByRole('option', { name: /未配置的验收模型/ })).toHaveCount(0);
    await pickerSearch.fill('fixture');
    await expect(page.getByRole('option', { name: /本地验收模型/ })).toBeVisible();
    await pickerSearch.press('Enter');
    // 选择即落盘为全局默认：重启后仍沿用该模型，而不是回落到初始默认值。
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.kapibala.settings.read().then((settings) => settings.defaultModel),
        ),
      )
      .toBe('fixture');
    const input = page.getByRole('textbox', { name: '发送消息' });
    const widthBefore = (await input.boundingBox())!.width;
    await input.fill('验证本地对话');
    expect((await input.boundingBox())!.width).toBeCloseTo(widthBefore, 0);
    expect(widthBefore).toBeGreaterThan(500);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByText('本地链路验证完成。', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
    expect(requests.length).toBeGreaterThan(0);
    expect((requests[0] as { model: string }).model).toBe('fixture');
    const bubble = page
      .getByRole('article', { name: '你的消息' })
      .first()
      .locator('.kpbl-user-bubble');
    const geometry = await bubble.evaluate((element) => ({
      width: element.getBoundingClientRect().width,
      parentWidth: element.parentElement!.getBoundingClientRect().width,
      rightGap:
        element.parentElement!.getBoundingClientRect().right -
        element.getBoundingClientRect().right,
    }));
    expect(geometry.width).toBeLessThan(geometry.parentWidth / 2);
    expect(geometry.rightGap).toBeLessThan(30);
    await page.evaluate(() => window.kapibala.settings.setDefault('fixture'));
    await send('write-proof-default');
    await approve();
    const defaultRoot = path.join(home, '.kapibala/workspaces/default');
    await expect.poll(() => fs.existsSync(path.join(defaultRoot, 'proof.txt'))).toBe(true);
    expect(fs.existsSync(path.join(home, 'proof.txt'))).toBe(false);
    await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
    // 右侧工作台：会话内手动展开先落到常驻「上下文」，再从「+」菜单进入「会话诊断」看板。
    const workbench = page.getByRole('complementary', { name: '工作台面板', exact: true });
    await page.getByRole('button', { name: '展开或收起工作台', exact: true }).click();
    await expect(workbench).toBeVisible();
    await expect(workbench.getByRole('tab', { name: '上下文', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await workbench.getByRole('button', { name: '新建工作台标签', exact: true }).click();
    await workbench.getByRole('menuitem', { name: /会话诊断/ }).click();
    await expect(workbench.getByRole('tab', { name: '详情与证据', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(workbench.getByRole('region', { name: '会话证据看板' })).toBeVisible();
    await workbench.getByRole('button', { name: '关闭工作台', exact: true }).click();
    await expect(workbench).toBeHidden();

    const composer = page.getByRole('textbox', { name: '发送消息' });
    const wide = await page.evaluate(() => matchMedia('(min-width: 1024px)').matches);
    console.log(
      `[desktop.spec] layout=${wide ? 'wide' : 'narrow'} innerWidth=${await page.evaluate(() => innerWidth)}`,
    );
    await composer.fill('保留中文草稿');
    await page.getByRole('button', { name: '查看详情', exact: true }).first().click();
    await expect(workbench).toBeVisible();
    await expect(workbench.getByRole('region', { name: '选中工具调用详情' })).toBeVisible();
    if (wide) {
      // 宽分栏布局：右侧工作台与左侧主对话并排，正文可继续输入，IME 组合键 Enter 不发送。
      await composer.press('Tab');
      await expect(workbench).toBeVisible();
      await composer.dispatchEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        isComposing: true,
        bubbles: true,
      });
      await expect(composer).toHaveValue('保留中文草稿');
      await composer.click();
      await expect(workbench).toBeVisible();
      const focusedCard = page.locator('.kpbl-omni-card:focus-within');
      await expect(focusedCard).toBeVisible();
      const focusContrast = () =>
        focusedCard.evaluate((el) => {
          const ctx = document.createElement('canvas').getContext('2d')!;
          const style = getComputedStyle(el);
          const luminance = () =>
            Array.from(ctx.getImageData(0, 0, 1, 1).data)
              .slice(0, 3)
              .reduce((sum, byte, index) => {
                const n = byte / 255;
                return (
                  sum +
                  [0.2126, 0.7152, 0.0722][index] *
                    (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4)
                );
              }, 0);
          ctx.fillStyle = style.backgroundColor;
          ctx.fillRect(0, 0, 1, 1);
          const surface = luminance();
          ctx.fillStyle = style.borderTopColor;
          ctx.fillRect(0, 0, 1, 1);
          const edge = luminance();
          return (Math.max(surface, edge) + 0.05) / (Math.min(surface, edge) + 0.05);
        });
      await expect.poll(focusContrast).toBeGreaterThanOrEqual(3);
      const selectedRow = page.locator('.kpbl-tree-select-btn[aria-current="page"]').first();
      expect.soft((await selectedRow.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(24);
    }
    await page.screenshot({ path: path.join(artifacts, 'details-1280.png') });
    await workbench.getByRole('button', { name: '关闭工作台', exact: true }).click();
    await expect(workbench).toBeHidden();
    await expect(composer).toHaveValue('保留中文草稿');

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 800));
    await send('cancel-stream');
    await expect(page.getByText('等待取消。', { exact: true })).toBeVisible();
    const stopButton = page.getByRole('button', { name: '停止', exact: true });
    const stopIconUsesDangerColor = await stopButton.locator('svg').evaluate((icon) => {
      const canvas = document.createElement('canvas').getContext('2d')!;
      const style = getComputedStyle(icon);
      canvas.fillStyle = style.getPropertyValue('--kpbl-status-danger');
      const dangerColor = canvas.fillStyle;
      canvas.fillStyle = style.color;
      return (
        canvas.fillStyle === dangerColor &&
        style.color !== getComputedStyle(icon.parentElement!).color
      );
    });
    expect(stopIconUsesDangerColor).toBe(true);
    await stopButton.click();
    await expect.poll(() => cancelled.count).toBe(1);
    await expect(page.getByRole('button', { name: '正在取消', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '会话操作', exact: true }).click();
    await page.getByRole('menuitem', { name: '关闭会话', exact: true }).click();
    await expect(page.getByRole('region', { name: '新建对话启动台', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '验证本地对话', exact: true }).click();
    await expect(page.getByText('验证本地对话', { exact: true }).last()).toBeVisible();
    const project = path.join(home, 'project');
    fs.mkdirSync(project);
    execFileSync('git', ['init', '--quiet', project]);
    await app.evaluate(({ dialog }, selection) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selection] });
    }, project);
    const beforeProjectCalls = requests.length;
    // 已打开会话内不再展示置灰的空间切换器（UX-3），统一经左栏「添加项目工作区」入口创建项目。
    await page.getByRole('button', { name: '添加项目工作区', exact: true }).first().click();
    const creation = page.getByRole('dialog', { name: '创建项目', exact: true });
    await creation.getByRole('textbox', { name: '项目名称', exact: true }).fill('API 项目');
    await expect(creation.getByText('在此电脑上添加文件夹')).toBeVisible();
    await expect(creation.getByRole('button', { name: '创建项目', exact: true })).toBeDisabled();
    await creation.getByRole('button', { name: '选择文件夹', exact: true }).click();
    await expect(creation.getByRole('textbox', { name: '项目名称', exact: true })).toHaveValue(
      'API 项目',
    );
    expect((await page.evaluate(() => window.kapibala.preferences.read())).recent).toHaveLength(0);
    await expect(creation.getByRole('button', { name: '创建项目', exact: true })).toBeEnabled();
    expect((await creation.boundingBox())!.width).toBeCloseTo(460, 0);
    await page.screenshot({
      path: path.join(artifacts, 'project-create-1280.png'),
      animations: 'disabled',
    });
    await creation.getByRole('button', { name: '创建项目', exact: true }).click();
    const confirmation = page.getByRole('dialog', { name: '信任此文件夹吗？', exact: true });
    await expect(confirmation).toBeVisible();
    expect((await confirmation.boundingBox())!.width).toBeCloseTo(460, 0);
    await page.screenshot({
      path: path.join(artifacts, 'project-trust-1280.png'),
      animations: 'disabled',
    });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(800, 600));
    await confirmation
      .getByRole('button', { name: '信任文件夹并创建', exact: true })
      .scrollIntoViewIfNeeded();
    await expect(
      confirmation.getByRole('button', { name: '信任文件夹并创建', exact: true }),
    ).toBeInViewport();
    await page.screenshot({
      path: path.join(artifacts, 'project-trust-800.png'),
      animations: 'disabled',
    });
    await page.evaluate(() => window.kapibala.preferences.update('dark'));
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await page.screenshot({
      path: path.join(artifacts, 'project-trust-dark.png'),
      animations: 'disabled',
    });
    await page.evaluate(() => window.kapibala.preferences.update('light'));
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 800));
    await confirmation.getByRole('button', { name: '取消', exact: true }).click();
    await expect(creation.getByRole('textbox', { name: '项目名称', exact: true })).toHaveValue(
      'API 项目',
    );
    await expect(
      creation.getByText(fs.realpathSync.native(project), { exact: true }),
    ).toBeVisible();
    expect(fs.existsSync(path.join(project, '.kapibala'))).toBe(false);
    expect((await page.evaluate(() => window.kapibala.preferences.read())).recent).toHaveLength(0);
    await creation.getByRole('button', { name: '创建项目', exact: true }).click();
    await confirmation.getByRole('button', { name: '信任文件夹并创建', exact: true }).click();
    await expect(creation).toBeHidden();
    await expect(page.getByRole('button', { name: 'API 项目', exact: true })).toBeVisible();
    expect((await page.evaluate(() => window.kapibala.preferences.read())).recent[0].name).toBe(
      'API 项目',
    );
    expect(requests.length).toBe(beforeProjectCalls);
    await expect(
      page.getByRole('button', { name: '在 API 项目 中新建对话', exact: true }),
    ).toBeVisible();
    // 新对话输入区可在已登记项目和默认空间之间切换，再在所选项目中创建会话。
    await page.getByRole('button', { name: '会话空间：API 项目' }).click();
    await page.getByRole('menuitemradio', { name: '默认空间' }).click();
    await expect(page.getByRole('button', { name: '会话空间：默认空间' })).toBeVisible();
    await page.getByRole('button', { name: '会话空间：默认空间' }).click();
    await page.getByRole('menuitemradio', { name: 'API 项目' }).click();
    await expect(page.getByRole('button', { name: '会话空间：API 项目' })).toBeVisible();
    await page.getByRole('button', { name: '新建对话', exact: true }).last().click();
    await stopDesktop(app);
    expect(fs.existsSync(path.join(userData, 'host-guard.json'))).toBe(false);
  } finally {
    await fixture.close();
  }
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright 要求首参为对象解构，用例输出目录经第二参 testInfo 读取
test('项目空间会话、跨空间待审批与重连后时间线恢复', async ({}, testInfo) => {
  const fixture = await launchDefaultSpaceFixture('kpbl-electron-project-', testInfo, 'fixture');
  const { app, page, userData, send, approve, errors } = fixture;
  try {
    const project = await openApiProjectSession(fixture);
    await send('write-proof-project');
    await approve();
    await expect.poll(() => fs.existsSync(path.join(project, 'proof.txt'))).toBe(true);
    await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
    await send('write-proof-pending');
    // 内联审批叠卡不阻断左栏切换：可直接切去默认空间，并通过左栏运行收件箱查看跨空间待审批会话。
    const queue = page.getByRole('region', { name: '待处理审批', exact: true });
    await expect(queue).toBeVisible();
    await page.getByRole('button', { name: '默认空间', exact: true }).click();
    const inbox = page.getByRole('region', { name: '运行收件箱', exact: true });
    await expect(inbox).toBeVisible();
    await expect(inbox.getByText('待审批').first()).toBeVisible();
    await page.reload();
    const projectToggle = page.getByRole('button', { name: 'API 项目', exact: true });
    await expect(projectToggle.getByText('API 项目', { exact: true })).toBeVisible();
    await projectToggle.click();
    expect(fs.existsSync(path.join(project, 'pending-proof.txt'))).toBe(false);
    await page
      .locator('.kpbl-workspace-group')
      .filter({ has: projectToggle })
      .last()
      .getByRole('button', { name: 'write-proof-project', exact: true })
      .click();
    await expect(page.getByText('本地链路验证完成。', { exact: true })).toBeVisible();
    // 重新进入同一会话须能处理原审批，且回环读取必须包含真实回合。
    await expect(queue).toBeVisible();
    const observed = await page.evaluate(async () => {
      const { items } = await window.kapibala.session.runtimeSubscribe(crypto.randomUUID());
      const active = items.find((item) => item.approvals > 0);
      if (!active) throw new Error('PENDING_APPROVAL_NOT_FOUND');
      const { url } = await (
        window as unknown as { kapibalaDaemon: { prepareLocalConnect(): Promise<{ url: string }> } }
      ).kapibalaDaemon.prepareLocalConnect();
      const ws = new WebSocket(url);
      try {
        await new Promise<void>((resolve, reject) => {
          ws.onopen = () => resolve();
          ws.onerror = () => reject(new Error('WS_FAILED'));
        });
        const rpc = <T>(method: string, params: unknown) =>
          new Promise<T>((resolve, reject) => {
            const id = crypto.randomUUID();
            ws.onmessage = (event) => {
              const msg = JSON.parse(event.data);
              if (msg.id === id) {
                if (msg.ok) resolve(msg.result);
                else reject(new Error(msg.code));
              }
            };
            ws.send(JSON.stringify({ id, method, params }));
          });
        const { sessionId, workspaceId } = active;
        const { subscriptionId } = await rpc<{ subscriptionId: string }>('timeline.subscribe', {
          sessionId,
          workspaceId,
        });
        const page = await rpc<{ items: { text?: string }[] }>('timeline.fetch', {
          subscriptionId,
          sessionId,
        });
        return page.items.some((item) => item.text?.includes('write-proof-pending'));
      } finally {
        ws.close();
      }
    });
    expect(observed).toBe(true);
    await approve();
    await expect.poll(() => fs.existsSync(path.join(project, 'pending-proof.txt'))).toBe(true);
    await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
    await stopDesktop(app);
    expect(fs.existsSync(path.join(userData, 'host-guard.json'))).toBe(false);
  } finally {
    await fixture.close();
  }
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright 要求首参为对象解构，用例输出目录经第二参 testInfo 读取
test('产物预览、Markdown 渲染与设置主题恢复', async ({}, testInfo) => {
  const fixture = await launchDefaultSpaceFixture('kpbl-electron-artifacts-', testInfo, 'fixture');
  const { app, page, home, userData, artifacts, requests, errors, send, approve } = fixture;
  try {
    await openApiProjectSession(fixture);
    const workbench = page.getByRole('complementary', { name: '工作台面板', exact: true });
    // 首个产物自动打开文件工作区文档；后续图片/Markdown/SVG 通过工具行 chip 或正文链接切换文档。
    await send('html-proof');
    await approve();
    await expect(workbench).toBeVisible();
    const previewButton = page.getByRole('button', { name: '预览 HTML', exact: true });
    await expect(previewButton).toBeVisible();
    await previewButton.click();
    await expect(workbench).toBeVisible();
    await expect(
      page.frameLocator('iframe[title="HTML 文件预览"]').getByText('preview-ran'),
    ).toBeVisible();
    await send('image-proof');
    await approve();
    const imageChip = page.getByRole('button', {
      name: '预览图片 preview-demo.png',
      exact: true,
    });
    await expect(imageChip).toBeVisible();
    await imageChip.click();
    await expect(workbench).toBeVisible();
    await expect(workbench.getByText(/图片解码失败/)).toBeVisible();
    await send('md-file-proof');
    await approve();
    const markdownLink = page.locator('.kapibala-prose').getByRole('button', {
      name: '预览文件 guide.md',
      exact: true,
    });
    await expect(markdownLink).toBeVisible();
    await markdownLink.click();
    await expect(workbench.getByRole('heading', { name: '统一预览 Markdown' })).toBeVisible();
    await workbench.getByRole('button', { name: '查看源码', exact: true }).click();
    await expect(workbench.getByText('# 统一预览 Markdown', { exact: true })).toBeVisible();
    /* 关闭再展开（UX-1）：文档栈按会话保留，手动重新展开恢复上次停驻的「文件」标签并停留在 guide.md。 */
    await workbench.getByRole('button', { name: '关闭工作台', exact: true }).click();
    await expect(workbench).toBeHidden();
    await page.getByRole('button', { name: '展开或收起工作台', exact: true }).click();
    await expect(workbench.getByRole('tab', { name: '文件', selected: true })).toBeVisible();
    await expect(workbench.getByRole('heading', { name: '统一预览 Markdown' })).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'unified-preview.png') });
    await send('svg-file-proof');
    await approve();
    const svgChip = page.getByRole('button', { name: '预览 SVG', exact: true });
    await expect(svgChip).toBeVisible();
    await svgChip.click();
    await expect(workbench.getByRole('img', { name: 'diagram.svg' })).toBeVisible();
    await expect(workbench.getByText(/32 × 16/)).toBeVisible();
    await workbench.getByRole('button', { name: '关闭工作台', exact: true }).click();
    await expect(workbench).toBeHidden();
    const artifactChip = page.getByRole('button', {
      name: '预览图片 preview-demo.png',
      exact: true,
    });
    await expect(artifactChip).toBeVisible();
    await artifactChip.click();
    await expect(workbench).toBeVisible();
    await workbench.getByRole('button', { name: '关闭工作台', exact: true }).click();
    // Markdown 效果：CJK 相邻的粗体可解析，data: 图片直接渲染。
    await send('markdown-proof');
    await expect(page.getByText('重点', { exact: true })).toBeVisible();
    await expect(page.getByRole('img', { name: '示意图' })).toBeVisible();
    expect(errors).toEqual([]);
    await page.screenshot({ path: path.join(artifacts, 'chat-1280.png') });
    await page.getByRole('button', { name: '打开设置' }).click();
    const settingsStage = page.getByRole('region', { name: '设置中心', exact: true });
    await expect(settingsStage).toBeVisible();
    const findSettings = settingsStage.getByRole('searchbox', { name: '搜索设置' });
    await findSettings.fill('mcp');
    await expect(settingsStage.getByRole('tabpanel', { name: '常规' })).toBeVisible({
      timeout: 2_000,
    });
    await findSettings.press('ArrowDown');
    await expect(settingsStage.getByRole('tab', { name: 'MCP 服务', exact: true })).toBeFocused({
      timeout: 2_000,
    });
    await findSettings.fill('');
    await expect(settingsStage.getByRole('tab', { name: '常规', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await settingsStage
      .getByRole('radiogroup', { name: '配色模式', exact: true })
      .getByRole('radio', { name: '深色', exact: true })
      .click();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    // 切至「模型与服务商」：点击「编辑模型 本地验收模型」打开单层模态框，已存 API Key 绝不回显明文。
    await settingsStage.getByRole('tab', { name: '模型与服务商', exact: true }).click();
    await settingsStage.getByRole('button', { name: '编辑模型 本地验收模型', exact: true }).click();
    const modelModal = page.getByRole('dialog', { name: /编辑模型 · 本地验收模型/ });
    await expect(modelModal).toBeVisible();
    await expect(modelModal.getByLabel('API Key（必填）')).toHaveValue('');
    const beforeCalls = requests.length;
    await modelModal.getByText('高级设置', { exact: true }).click();
    await modelModal.getByRole('button', { name: '128k', exact: true }).click();
    await expect(
      modelModal.getByRole('spinbutton', { name: '上下文窗口', exact: true }),
    ).toHaveValue('128000');
    await modelModal.getByRole('button', { name: '8k', exact: true }).click();
    await expect(
      modelModal.getByRole('spinbutton', { name: '最大输出 Token', exact: true }),
    ).toHaveValue('8000');
    await modelModal.getByRole('spinbutton', { name: '最大输出 Token', exact: true }).fill('256');
    await modelModal.getByRole('button', { name: '保存到本地', exact: true }).click();
    await expect(settingsStage.getByText('已保存到本地配置。', { exact: true })).toBeVisible();
    expect(
      JSON.parse(fs.readFileSync(path.join(home, '.kapibala/settings.json'), 'utf8')).profiles.find(
        (profile: { id: string }) => profile.id === 'fixture',
      ).maxOutputTokens,
    ).toBe(256);
    expect(requests.length).toBe(beforeCalls);
    // 权限审批：全局默认只允许常规三档（Plan / Approval / Auto），FullAccess 仅限当前会话单独开启。
    await settingsStage.getByRole('tab', { name: '权限审批', exact: true }).click();
    await settingsStage.getByRole('radio', { name: '自主模式', exact: true }).click();
    await page.screenshot({ path: path.join(artifacts, 'settings-permission.png') });
    await expect
      .poll(() =>
        page.evaluate(() => window.kapibala.settings.read().then((item) => item.permissionMode)),
      )
      .toBe('Auto');
    await settingsStage.getByRole('button', { name: '返回工作台', exact: true }).click();
    await expect(settingsStage).toBeHidden();
    await page.screenshot({ path: path.join(artifacts, 'chat-dark.png') });
    // 在新页面握手后立即推送系统主题变化，覆盖 preload 已接管端口、React 尚未订阅的窗口。
    await app.evaluate(({ ipcMain, nativeTheme }) => {
      ipcMain.once('kpbl:ready', () => {
        setImmediate(() => nativeTheme.emit('updated'));
      });
    });
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await expect.poll(() => page.getByRole('alert').allTextContents()).toEqual([]);
    await expect(page.getByRole('button', { name: 'API 项目', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '打开设置' }).click();
    await settingsStage.getByRole('tab', { name: '常规', exact: true }).click();
    await settingsStage
      .getByRole('radiogroup', { name: '配色模式', exact: true })
      .getByRole('radio', { name: '浅色', exact: true })
      .click();
    await settingsStage.getByRole('button', { name: '返回工作台', exact: true }).click();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(800, 600));
    await expect(page.locator('.kpbl-app-shell')).toHaveAttribute('data-viewport', 'minimal');
    await expect(page.locator('aside.kpbl-nav-rail').first()).toHaveAttribute(
      'data-collapsed',
      'true',
    );
    await page.screenshot({ path: path.join(artifacts, 'chat-800.png') });
    const bounds = await page.evaluate(() => ({
      width: innerWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    expect(bounds.scroll).toBeLessThanOrEqual(bounds.width);
    await stopDesktop(app);
    expect(fs.existsSync(path.join(userData, 'host-guard.json'))).toBe(false);
  } finally {
    await fixture.close();
  }
});

test('常规设置（三卡配色、中英双语、字体字号、恢复默认）与会话归档只读内容预览恢复', async () => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-electron-general-archive-');
  const defaultRoot = path.join(home, '.kapibala/workspaces/default');
  fs.mkdirSync(defaultRoot, { recursive: true });
  writeSettings(home, {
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
  });
  const seeded = await new SessionManager({
    workspaceRoot: defaultRoot,
    projectRootMode: 'exact',
    homeDirectory: home,
  }).create();
  await seeded.store.append({
    role: 'user',
    content: [{ type: 'text', text: '归档内容验收会话' }],
  });
  await seeded.store.append({
    role: 'assistant',
    content: [
      { type: 'text', text: '归档正文包含**关键结论**。' },
      {
        type: 'tool_use',
        id: 'arch-tool-1',
        name: 'read_file',
        input: { path: 'docs/RELEASES.md' },
      },
    ],
  });
  await seeded.store.append({
    role: 'tool',
    content: [
      {
        type: 'tool_result',
        toolUseId: 'arch-tool-1',
        content: 'v0.1.6 General & Archives',
        durationMs: 8,
      },
    ],
  });
  await seeded.release();

  const app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
  try {
    const page = await firstWindow(app);
    const convBtn = page.getByRole('button', { name: '归档内容验收会话', exact: true });
    const settingsStage = page.getByRole('region', { name: '设置中心', exact: true });
    await expect(convBtn).toBeVisible();

    await test.step('侧栏快捷归档后可通过撤销恢复会话', async () => {
      await convBtn.hover();
      await page.getByRole('button', { name: '归档「归档内容验收会话」', exact: true }).click();
      await expect(convBtn).toHaveCount(0);
      await page.getByRole('button', { name: '撤销', exact: true }).click();
      await expect(convBtn).toBeVisible();
    });

    await test.step('通过键盘从会话标题进入行操作菜单，确认归档后从活跃列表收起。', async () => {
      await convBtn.press('Tab');
      const conversationActions = page.getByRole('button', {
        name: '会话操作：归档内容验收会话',
        exact: true,
      });
      await expect(conversationActions).toBeFocused();
      await conversationActions.press('Enter');
      await page.getByRole('menuitem', { name: '归档会话', exact: true }).click();
      await expect(convBtn).toHaveCount(0);
      await page.getByRole('button', { name: /关闭通知：.*归档内容验收会话/ }).click();
    });

    await test.step('打开设置默认落入首栏「常规」：验证字体/字号实时写入 CSS 变量、中英双语切换联动原生菜单与恢复默认设置', async () => {
      await page.getByRole('button', { name: '打开设置' }).click();
      await expect(settingsStage).toBeVisible();
      await expect(settingsStage.getByRole('tab', { name: '常规', exact: true })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await settingsStage.getByRole('combobox', { name: '对话阅读字号', exact: true }).click();
      await page.getByRole('option', { name: '17 px', exact: true }).click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            getComputedStyle(document.documentElement).getPropertyValue('--kpbl-text-prose').trim(),
          ),
        )
        .toBe('17px');
      await settingsStage
        .getByRole('combobox', { name: '代码与终端等宽字体', exact: true })
        .click();
      await page.getByRole('option', { name: 'JetBrains Mono', exact: true }).click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            getComputedStyle(document.documentElement).getPropertyValue('--kpbl-font-mono'),
          ),
        )
        .toContain('JetBrains Mono');

      await settingsStage.getByRole('combobox', { name: '界面语言', exact: true }).click();
      await page.getByRole('option', { name: 'English', exact: true }).click();
      const settingsStageEn = page.getByRole('region', { name: 'Settings Center', exact: true });
      await expect(
        settingsStageEn.getByRole('tab', { name: 'General', exact: true }),
      ).toBeVisible();
      await expect(
        settingsStageEn.getByRole('button', { name: 'Back to Workspace', exact: true }),
      ).toBeVisible();
      const menuLabelsEn = await app.evaluate(({ Menu }) =>
        (Menu.getApplicationMenu()?.items ?? []).map((item) => item.label),
      );
      expect(menuLabelsEn).toEqual(expect.arrayContaining(['Edit', 'View']));

      await settingsStageEn.getByRole('button', { name: 'Reset to Defaults', exact: true }).click();
      const resetDialog = page.getByRole('dialog', {
        name: 'Reset General Settings?',
        exact: true,
      });
      await expect(resetDialog).toBeVisible();
      await resetDialog.getByRole('button', { name: 'Reset Settings', exact: true }).click();
      await expect(resetDialog).toBeHidden();
      await expect(settingsStage.getByRole('tab', { name: '常规', exact: true })).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(() =>
            getComputedStyle(document.documentElement).getPropertyValue('--kpbl-text-prose').trim(),
          ),
        )
        .toBe('15px');
    });

    await test.step('切至「会话归档」：检索并点击「查看内容」打开只读预览弹窗，核验正文与工具摘要后一键「恢复并打开对话」', async () => {
      await settingsStage.getByRole('tab', { name: '会话归档', exact: true }).click();
      const archiveSearch = settingsStage.getByRole('searchbox', {
        name: '搜索已归档会话',
        exact: true,
      });
      await expect(archiveSearch).toBeVisible();
      await archiveSearch.fill('归档内容验收');
      await settingsStage
        .getByRole('button', { name: '查看内容 归档内容验收会话', exact: true })
        .click();
      const archiveModal = page.getByRole('dialog', {
        name: /归档对话预览 · 归档内容验收会话/,
      });
      await expect(archiveModal).toBeVisible();
      await expect(archiveModal.getByText('关键结论', { exact: true })).toBeVisible();
      await expect(archiveModal.getByText(/read_file/).first()).toBeVisible();
      await archiveModal.getByRole('button', { name: '恢复并打开对话', exact: true }).click();
      await expect(settingsStage).toBeHidden();
      await expect(convBtn).toBeVisible();
      await expect(page.getByText('关键结论', { exact: true })).toBeVisible();
    });
    await stopDesktop(app);
  } finally {
    await app.close().catch(() => {});
    dispose();
  }
});

test('默认目录不可用时保持阻断且可使用项目入口，不回退到 home', async () => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-electron-unavailable-');
  fs.mkdirSync(path.join(home, '.kapibala'));
  fs.writeFileSync(path.join(home, '.kapibala/workspaces'), 'occupied');
  const project = path.join(home, 'project');
  fs.mkdirSync(project);
  const app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
  try {
    const page = await firstWindow(app);
    await expect(page.getByRole('alert')).toContainText('无法使用默认空间');
    await expect(page.getByRole('button', { name: '新建对话', exact: true }).last()).toBeDisabled();
    await app.evaluate(({ dialog }, selection) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selection] });
    }, project);
    // 项目创建入口统一在输入框旁的空间选择器：现有项目、最近项目与新建项目在同一菜单。
    await page.getByRole('button', { name: /会话空间：|选择空间/ }).click();
    await page.getByRole('menuitem', { name: '新建项目' }).click();
    await page.getByRole('button', { name: '选择文件夹', exact: true }).click();
    await page.getByRole('button', { name: '创建项目', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '信任此文件夹吗？', exact: true })).toBeVisible();
    await page
      .getByRole('dialog', { name: '信任此文件夹吗？', exact: true })
      .getByRole('button', { name: '取消', exact: true })
      .click();
    await page
      .getByRole('dialog', { name: '创建项目', exact: true })
      .getByRole('button', { name: '取消', exact: true })
      .click();
    expect(fs.readFileSync(path.join(home, '.kapibala/workspaces'), 'utf8')).toBe('occupied');
    expect(fs.existsSync(path.join(home, 'proof.txt'))).toBe(false);
    await stopDesktop(app);
    expect(fs.existsSync(path.join(userData, 'host-guard.json'))).toBe(false);
  } finally {
    await app.close().catch(() => {});
    dispose();
  }
});

test('Host 异常退出保留 guard，下一次启动不自动 fork 或重放', async () => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-electron-crash-');
  let app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
  try {
    let page = await firstWindow(app);
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();
    const record = fs.readFileSync(path.join(userData, 'host-guard.json'), 'utf8');
    await app.evaluate(({ app }) => {
      const host = app.getAppMetrics().find((item) => item.name === 'Kapibala Local Daemon');
      if (!host) throw new Error('Missing utility Host');
      process.kill(host.pid, 'SIGKILL');
    });
    await expect(page.getByRole('alert')).toContainText('Host 已断开');
    expect(fs.readFileSync(path.join(userData, 'host-guard.json'), 'utf8')).toBe(record);
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    });
    await stopDesktop(app);
    app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
    page = await firstWindow(app);
    await expect(page.getByRole('alert')).toContainText('上次执行未确认完成清理');
    expect(
      await app.evaluate(
        ({ app }) =>
          app.getAppMetrics().filter((item) => item.name === 'Kapibala Local Daemon').length,
      ),
    ).toBe(0);
    expect(fs.readFileSync(path.join(userData, 'host-guard.json'), 'utf8')).toBe(record);
    await stopDesktop(app);
    expect(fs.existsSync(path.join(userData, 'host-guard.json'))).toBe(true);
  } finally {
    await app.close().catch(() => {});
    dispose();
  }
});

test('Host 端口失联后可清理旧进程并重新连接', async () => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-electron-port-loss-');
  const app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
  try {
    const page = await firstWindow(app);
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();
    const oldHost = await page.evaluate(() => window.kapibala.app.getInfo());

    // 只对下一条发往 Host 的设置请求模拟底层端口发送失败，保留真实 utility process 供清理。
    await app.evaluate(({ MessageChannelMain }) => {
      const { port1, port2 } = new MessageChannelMain();
      const prototype = Object.getPrototypeOf(port1);
      const post = prototype.postMessage;
      port1.close();
      port2.close();
      prototype.postMessage = function (message: unknown, transfer: unknown) {
        if (typeof message === 'string' && JSON.parse(message).body?.method === 'settings.read') {
          prototype.postMessage = post;
          throw new Error('Simulated failure containing private provider data');
        }
        return post.call(this, message, transfer);
      };
    });
    await page.evaluate(() => window.kapibala.settings.read().catch(() => {}));
    await expect(page.getByRole('alert')).toContainText('Host 已断开');
    expect(
      await app.evaluate(({ app }) =>
        app.getAppMetrics().some((item) => item.name === 'Kapibala Local Daemon'),
      ),
    ).toBe(true);
    await page.getByRole('button', { name: '核查并重新连接' }).click();
    await expect
      .poll(() => page.evaluate(() => window.kapibala.app.getInfo()).catch(() => oldHost))
      .not.toMatchObject({ hostInstanceId: oldHost.hostInstanceId });
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled({ timeout: 15_000 });
    const diagnostic = fs.readFileSync(path.join(userData, 'host-fault.json'), 'utf8');
    expect(JSON.parse(diagnostic)).toMatchObject({
      hostInstanceId: oldHost.hostInstanceId,
      reason: 'POST_FAILED',
    });
    expect(diagnostic).not.toContain('private provider data');
    await stopDesktop(app);
    expect(fs.existsSync(path.join(userData, 'host-guard.json'))).toBe(false);
  } finally {
    await app.close().catch(() => {});
    dispose();
  }
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright 要求首参为对象解构，用例输出目录经第二参 testInfo 读取
test('千条历史虚拟化、Markdown 复制、阅读位置与已卸载触发器焦点返回', async ({}, testInfo) => {
  const artifacts = testArtifacts(testInfo);
  const { home, dispose } = createIsolatedHome('kpbl-electron-history-');
  const root = path.join(home, '.kapibala/workspaces/default');
  fs.mkdirSync(root, { recursive: true });
  writeSettings(home, {
    profiles: [
      {
        id: 'fixture',
        name: '离线观察模型',
        provider: 'openai-compatible',
        modelName: 'fixture',
        baseURL: 'http://127.0.0.1:1/v1',
        apiKeyEnv: 'FIXTURE_KEY',
        apiKey: 'test-only-offline-key',
        contextWindow: 32000,
      },
    ],
    defaultModel: 'fixture',
  });
  const handle = await new SessionManager({
    workspaceRoot: root,
    projectRootMode: 'exact',
    homeDirectory: home,
  }).create();
  for (let i = 0; i < 500; i++) {
    await handle.store.append({
      role: 'user',
      content: [{ type: 'text', text: i === 0 ? '长历史滚动验收' : `第 ${i} 条问题` }],
    });
    await handle.store.append({
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: `第 ${i} 条回复\n\n${'用于真实阅读位置和动态测量的长段落。'.repeat(30)}`,
        },
      ],
    });
  }
  await handle.store.append({ role: 'user', content: [{ type: 'text', text: '显示代码和工具' }] });
  await handle.store.append({
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: '可折叠的公开思考' },
      {
        type: 'text',
        text: '# Markdown 验收\n\n```typescript\nconst answer = 42;\n```\n\n| 名称 | 值 |\n| --- | --- |\n| answer | 42 |\n\n<script>window.forbidden = true</script>',
      },
      { type: 'tool_use', id: 'history-tool', name: 'read_file', input: { path: 'proof.txt' } },
    ],
  });
  await handle.store.append({
    role: 'tool',
    content: [
      {
        type: 'tool_result',
        toolUseId: 'history-tool',
        content:
          '只读历史工具结果\n--- a/proof.txt\n+++ b/proof.txt\n@@ -1 +1 @@\n-旧内容\n+新内容',
        durationMs: 12,
      },
    ],
  });
  await handle.release();
  // 后续元数据晚于长历史，确保长历史位于第二页；通过真实列表验证后台刷新保留页码。
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  const histories = new SessionManager({
    workspaceRoot: root,
    projectRootMode: 'exact',
    homeDirectory: home,
  });
  for (let i = 0; i < 50; i++) {
    const other = await histories.create();
    await other.store.append({
      role: 'user',
      content: [
        { type: 'text', text: i === 0 ? '分页对话 test-only-offline-key' : `分页对话 ${i}` },
      ],
    });
    await other.release();
  }
  const app = await launchDesktop({
    args: [entry],
    env: desktopEnvironment(home, path.join(home, 'desktop-state')),
  });
  try {
    const page = await firstWindow(app);
    await page.getByRole('button', { name: '搜索或运行命令' }).click();
    const palette = page.getByRole('dialog', { name: '命令面板', exact: true });
    const search = palette.getByRole('combobox', { name: '搜索会话或命令' });
    // 近期会话的名字直接可见；键盘切换结果时同一选择也有文字反馈和可访问焦点。
    await expect(palette.getByText(/^分页对话 \d+$/).nth(1)).toBeVisible({ timeout: 2_000 });
    await search.press('ArrowDown');
    const activeChoice = palette.locator('[data-highlighted="true"]');
    await expect(activeChoice.getByText(/^分页对话 \d+$/)).toBeVisible();
    await expect(search).toBeFocused();
    const activeId = await activeChoice.getAttribute('id');
    expect(activeId).toBeTruthy();
    await expect(search).toHaveAttribute('aria-activedescendant', activeId!);
    await search.fill('test-only-offline-key');
    await expect(palette.getByText('没有匹配的会话或命令。')).toBeVisible();
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1_000));
    await search.fill('长历史滚动验收');
    try {
      await expect(palette.getByRole('status')).toHaveText('正在搜索会话…', {
        timeout: 2_000,
      });
    } finally {
      await page.clock.resume();
    }
    await expect(palette.getByRole('option', { name: /长历史滚动验收/ })).toBeVisible();
    const clearSearch = palette.getByRole('button', { name: '清空搜索', exact: true });
    await search.press('Tab');
    await expect(clearSearch).toBeFocused();
    await clearSearch.press('Enter');
    await expect(search).toHaveValue('');
    await expect(search).toBeFocused({ timeout: 2_000 });
    await page.keyboard.press('Escape');
    await expect(palette).toBeHidden();
    await page.getByRole('button', { name: '下一页', exact: true }).click();
    await page.getByRole('button', { name: '长历史滚动验收', exact: true }).click();
    await expect(page.getByText('2 / 2', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Markdown 验收', exact: true })).toBeVisible();
    expect(await page.getByRole('article').count()).toBeLessThan(40);
    await expect(page.getByText('可折叠的公开思考', { exact: true })).toBeHidden();
    await page.getByRole('button', { name: '思考过程', exact: true }).click();
    await expect(page.getByText('可折叠的公开思考', { exact: true })).toBeVisible();
    const workbench = page.getByRole('complementary', { name: '工作台面板', exact: true });
    await page.getByRole('button', { name: '查看详情', exact: true }).click();
    await expect(workbench).toBeVisible();
    await expect(workbench.getByText(/\+新内容/)).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'diff-preview.png') });
    await workbench.getByRole('button', { name: '关闭工作台', exact: true }).click();
    await expect(workbench).toBeHidden();
    const readClipboard = await captureClipboard(app, page);
    await page.getByRole('button', { name: '复制代码', exact: true }).click();
    await expect.poll(readClipboard).toBe('const answer = 42;');
    expect(await page.evaluate(() => 'forbidden' in window)).toBe(false);
    await page.getByRole('button', { name: /当前会话模型/ }).click();
    const roleSection = page.getByRole('region', { name: '会话角色', exact: true });
    const fastRole = roleSection.getByRole('button', { name: '快速', exact: true });
    await expect(fastRole).toBeVisible();
    await fastRole.click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: /当前会话模型/ })).toContainText('快速');
    await page.getByRole('button', { name: /会话模式/ }).click();
    await page.getByRole('menuitemradio', { name: /计划模式/ }).click();
    await expect(page.getByRole('button', { name: /会话模式/ })).toContainText('计划模式');
    await page.getByRole('button', { name: /会话模式/ }).click();
    await page.getByRole('menuitemradio', { name: /变更前确认/ }).click();
    await page.getByRole('textbox', { name: '发送消息' }).fill('切换后保留的草稿');
    const sendButton = page.getByRole('button', { name: '发送', exact: true });
    const styles: unknown[] = [];
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((theme) => window.kapibala.preferences.update(theme), theme);
      await expect(page.locator('html')).toHaveAttribute('data-mode', theme);
      for (const state of ['normal', 'hover', 'focus', 'active'] as const) {
        await page.mouse.move(0, 0);
        if (state === 'hover' || state === 'active') await sendButton.hover();
        if (state === 'focus') {
          await sendButton.focus();
          await page.keyboard.press('Shift+Tab');
          await page.keyboard.press('Tab');
          await expect(sendButton).toBeFocused();
        }
        if (state === 'active') await page.mouse.down();
        styles.push(
          await sendButton.evaluate(
            (button, scenario) => {
              const style = getComputedStyle(button);
              const canvas = document.createElement('canvas');
              canvas.width = 1;
              canvas.height = 1;
              const context = canvas.getContext('2d')!;
              const rgb = (color: string) => {
                context.clearRect(0, 0, 1, 1);
                context.fillStyle = color;
                context.fillRect(0, 0, 1, 1);
                return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
              };
              const compositeOn = (fg: string, bg: string) => {
                context.clearRect(0, 0, 1, 1);
                context.fillStyle = bg;
                context.fillRect(0, 0, 1, 1);
                context.fillStyle = fg;
                context.fillRect(0, 0, 1, 1);
                const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
                return `rgb(${r}, ${g}, ${b})`;
              };
              const luminance = (color: string) =>
                rgb(color)
                  .map((byte) => {
                    const value = byte / 255;
                    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
                  })
                  .reduce((total, value, i) => total + value * [0.2126, 0.7152, 0.0722][i], 0);
              const contrast = (a: string, b: string) => {
                const x = luminance(a);
                const y = luminance(b);
                return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
              };
              const cardBg =
                getComputedStyle(button.closest('.kpbl-omni-card') ?? document.body)
                  .backgroundColor || style.backgroundColor;
              const effectiveBg = compositeOn(style.backgroundColor, cardBg);
              const effectiveOutline = compositeOn(style.outlineColor, cardBg);
              return {
                ...scenario,
                textContrast: contrast(style.color, effectiveBg),
                boundaryContrast: contrast(effectiveBg, cardBg),
                focusContrast: contrast(effectiveOutline, cardBg),
                color: style.color,
                background: effectiveBg,
                focus: effectiveOutline,
                outlineWidth: style.outlineWidth,
                base: cardBg,
              };
            },
            { theme, state },
          ),
        );
        if (state === 'active') {
          await page.mouse.move(0, 0);
          await page.mouse.up();
        }
      }
    }
    fs.writeFileSync(path.join(artifacts, 'button-states.json'), JSON.stringify(styles, null, 2));
    for (const sample of styles as Array<{
      state: string;
      textContrast: number;
      boundaryContrast: number;
      focusContrast: number;
      outlineWidth: string;
    }>) {
      expect(sample.textContrast).toBeGreaterThanOrEqual(4.5);
      expect(sample.boundaryContrast).toBeGreaterThanOrEqual(3);
      if (sample.state === 'focus') {
        expect(sample.focusContrast).toBeGreaterThanOrEqual(1.8);
        // Windows 分数缩放（如 125% DPI）会将 2px CSS outline 吸附到整数物理像素再折回 CSS 像素（约 1.6px）。
        expect(Number.parseFloat(sample.outlineWidth)).toBeGreaterThanOrEqual(1.5);
      }
    }
    await page.evaluate(() => window.kapibala.preferences.update('system'));
    await app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = 'dark';
    });
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = 'light';
    });
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'light');
    expect(
      await page.evaluate(() => window.kapibala.preferences.read().then((prefs) => prefs.theme)),
    ).toBe('system');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await sendButton.evaluate((button) => getComputedStyle(button).transitionDuration)).toBe(
      '0s',
    );
    await page.getByRole('button', { name: '查看详情', exact: true }).click();
    await expect(workbench).toBeVisible();
    const log = page.getByRole('log', { name: '对话内容' });
    const scrollHistoryToStart = () =>
      log.evaluate((element) => {
        // 同一事件循环完成滚轮意图与位移，避免待处理的贴底事件在两次 IPC 间重启自动跟随。
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
        // 贴底校准已排队的滚动事件可能晚于滚轮输入，不能重新打开自动跟随。
        element.dispatchEvent(new Event('scroll'));
        element.scrollTop = 0;
      });
    await scrollHistoryToStart();
    await expect(page.getByRole('button', { name: '查看详情', exact: true })).toHaveCount(0);
    await workbench.getByRole('button', { name: '关闭工作台', exact: true }).click();
    await expect(workbench).toBeHidden();
    await page.getByRole('button', { name: '新建对话', exact: true }).first().click();
    await page.getByRole('button', { name: '长历史滚动验收', exact: true }).click();
    await expect(page.getByRole('textbox', { name: '发送消息' })).toHaveValue('切换后保留的草稿');
    await scrollHistoryToStart();
    await expect(page.getByRole('button', { name: '返回底部', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '返回底部', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Markdown 验收', exact: true })).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'history-virtualized.png') });
    await stopDesktop(app);
  } finally {
    await app.close().catch(() => {});
    dispose();
  }
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright 要求首参为对象解构，用例输出目录经第二参 testInfo 读取
test('渲染层异常由错误边界兜底，恢复界面可重载回正常会话', async ({}, testInfo) => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-electron-boundary-');
  const app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
  const page = await firstWindow(app);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    const artifacts = testArtifacts(testInfo);
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();
    // 注入必须发生在渲染期：专用事件只把探针置位，下一次渲染抛错并由错误边界兜底。
    await page.evaluate(() => {
      window.dispatchEvent(new Event('kpbl-e2e-render-fault'));
    });
    await expect(page.getByRole('heading', { name: '界面渲染出现异常' })).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'boundary-fallback.png') });
    // 按钮动作就是整页重载，noWaitAfter 避免 Playwright 把导航本身当待完成动作等待。
    await page.getByRole('button', { name: '重新加载界面', exact: true }).click({
      noWaitAfter: true,
    });
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();
    // 边界捕获的渲染错误不是未处理异常，不应产生 pageerror。
    expect(errors).toEqual([]);
    await stopDesktop(app);
  } finally {
    await app.close().catch(() => {});
    dispose();
  }
});

test('项目工作区写入图片后自动预览并保留 chip 入口', async () => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-electron-artifact-');
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-artifact-project-'));
  execFileSync('git', ['init', '--quiet', project]);
  const server = await startLocalServer(async (request, response) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = JSON.parse(data);
    const input =
      [...body.messages].reverse().find((message: { role: string }) => message.role === 'user')
        ?.content ?? '';
    // 模型先写出一张 .png（内容不是真实位图），随后正常收尾；预览读取必然失败走占位分支。
    if (input.includes('image-proof') && body.messages.at(-1)?.role !== 'tool') {
      replyToolCalls(
        response,
        {
          id: 'call-image',
          name: 'write_file',
          arguments: { path: 'preview-demo.png', content: 'not-a-real-png' },
        },
        { id: 'fixture' },
      );
      return;
    }
    replyText(response, '本地链路验证完成。', { id: 'fixture' });
  });
  writeSettings(home, {
    profiles: [
      {
        id: 'fixture',
        name: '本地验收模型',
        provider: 'openai-compatible',
        modelName: 'fixture',
        baseURL: `${server.baseURL}/v1`,
        apiKeyEnv: 'KPBL_FIXTURE_KEY',
        apiKey: 'test-only-local-credential',
        contextWindow: 32000,
      },
    ],
    defaultModel: 'fixture',
  });
  const app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
  try {
    const page = await firstWindow(app);
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();
    // 默认空间位于 ~/.kapibala 下（按设计整根排除），产物只能来自真实项目工作区。
    await app.evaluate(({ dialog }, selection) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selection] });
    }, project);
    await page.getByRole('button', { name: /会话空间：|选择空间/ }).click();
    await page.getByRole('menuitem', { name: '新建项目' }).click();
    const creation = page.getByRole('dialog', { name: '创建项目', exact: true });
    await creation.getByRole('textbox', { name: '项目名称', exact: true }).fill('产物项目');
    await creation.getByRole('button', { name: '选择文件夹', exact: true }).click();
    await creation.getByRole('button', { name: '创建项目', exact: true }).click();
    await page
      .getByRole('dialog', { name: '信任此文件夹吗？', exact: true })
      .getByRole('button', { name: '信任文件夹并创建', exact: true })
      .click();
    await expect(creation).toBeHidden();
    await page.getByRole('button', { name: /会话空间：|选择空间/ }).click();
    await page.getByRole('menuitemradio', { name: '产物项目', exact: true }).click();
    await page.getByRole('button', { name: '新建对话', exact: true }).last().click();
    await page.getByRole('textbox', { name: '发送消息' }).fill('image-proof');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const queue = page.getByRole('region', { name: '待处理审批', exact: true });
    await expect(queue).toBeVisible();
    await queue.getByRole('button', { name: '批准一次', exact: true }).click();
    await expect(queue).toBeHidden();
    const dock = page.getByRole('complementary', { name: '工作台面板', exact: true });
    await expect(dock).toBeVisible();
    const selectedPreview = dock.getByRole('tab', { name: /preview-demo\.png/ });
    await expect(selectedPreview).toHaveAttribute('aria-selected', 'true');
    await expect(dock.getByText(/图片解码失败/)).toBeVisible();
    await dock.getByRole('button', { name: '关闭工作台', exact: true }).click();
    await expect(dock).toBeHidden();
    const chip = page.getByRole('button', { name: '预览图片 preview-demo.png', exact: true });
    await expect(chip).toBeVisible();
    await chip.click();
    await expect(dock).toBeVisible();
    // UX-1：页头常驻入口手动重开恢复收起前正在看的「文件」标签与最新预览，同时可随时切回「上下文」。
    await dock.getByRole('button', { name: '关闭工作台', exact: true }).click();
    await expect(dock).toBeHidden();
    await page.getByRole('button', { name: '展开或收起工作台', exact: true }).click();
    await expect(dock).toBeVisible();
    await expect(dock.getByRole('tab', { name: '文件', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(dock.getByRole('tab', { name: /preview-demo\.png/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await dock.getByRole('tab', { name: '上下文', exact: true }).click();
    await expect(dock.getByRole('tab', { name: '上下文', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await stopDesktop(app);
  } finally {
    await app.close().catch(() => {});
    await server.close();
    dispose();
    fs.rmSync(project, { recursive: true, force: true });
  }
});
