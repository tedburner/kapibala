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
import { createSseGate, replyText, sseChunk, sseDone, sseHead } from './support/sse.js';
import { expect, test } from './support/test.js';

const entry = path.resolve('.');

/**
 * 可控流中途不变量：用闸门在真实 SSE 流半程暂停，先断言中间态，再放行或取消。
 *
 * 设计取舍（对齐 magpie live e2e 的 release-channel 思路）：中间态断言依赖
 * “服务端尚未放行”这一事实（布尔/计数），而不是固定延时；`createSseGate`
 * 只放行一次，用例 finally 必须再次 open，避免夹具关闭时仍有挂起的响应处理。
 */
test('流式回复半程：首段落屏即为中间态、放行后完整收尾', async () => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-e2e-midflight-');
  const gate = createSseGate();
  let requests = 0;
  let settled = false;
  const server = await startLocalServer(async (request, response) => {
    for await (const _chunk of request) {
      // 消费请求体即可
    }
    requests += 1;
    sseHead(response);
    sseChunk(response, { content: '第一段已到达。' }, { id: 'mid-stream' });
    await gate.wait();
    sseChunk(response, { content: '第二段收尾。' }, { id: 'mid-stream' });
    sseChunk(response, {}, { id: 'mid-stream', finishReason: 'stop' });
    sseDone(response);
    response.end();
    settled = true;
  });
  writeSettings(home, {
    profiles: [
      {
        id: 'mid-stream-fixture',
        name: '流式中途验收模型',
        provider: 'openai-compatible',
        modelName: 'mid-stream-fixture',
        baseURL: `${server.baseURL}/v1`,
        apiKeyEnv: 'KPBL_MIDFLIGHT_KEY',
        apiKey: 'test-only-midflight-credential',
        contextWindow: 32000,
      },
    ],
    defaultModel: 'mid-stream-fixture',
  });
  const app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
  try {
    const page = await firstWindow(app);
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();
    await page.getByRole('textbox', { name: '发送消息' }).fill('mid-stream-check');
    await page.getByRole('button', { name: '发送', exact: true }).click();

    // 中途不变量：首段已经落屏并处于生成态，但整轮尚未结束（服务端仍被闸门挂住、第二段未出现）。
    await expect(page.getByText(/第一段已到达。/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: '停止', exact: true })).toBeVisible();
    await expect(page.getByText(/第二段收尾。/)).toHaveCount(0);
    expect(requests).toBe(1);
    expect(settled).toBe(false);

    // 放行后终态：两段合并为完整回复，生成态消失，服务端流已收尾。
    gate.open();
    await expect(page.getByText(/第二段收尾。/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/第一段已到达。第二段收尾。/)).toBeVisible();
    await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
    await expect.poll(() => settled).toBe(true);
    await stopDesktop(app);
  } finally {
    gate.open();
    await app.close().catch(() => {});
    await server.close();
    dispose();
  }
});

test('流式回复半程取消：连接释放且取消后的残余文本不落屏', async () => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-e2e-midflight-cancel-');
  const gate = createSseGate();
  let cancelled = 0;
  const server = await startLocalServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk.toString('utf8');
    if (raw.includes('after-cancel')) {
      replyText(response, '取消后继续可用。', { id: 'after-cancel' });
      return;
    }
    sseHead(response);
    sseChunk(response, { content: '取消前已落屏。' }, { id: 'cancel-mid' });
    response.on('close', () => {
      cancelled += 1;
    });
    await gate.wait();
    // 客户端已断开时 `sseWrite` 会静默跳过，这里只在连接仍存活时补全流。
    sseChunk(response, { content: '取消后不应到达。' }, { id: 'cancel-mid' });
    sseChunk(response, {}, { id: 'cancel-mid', finishReason: 'stop' });
    sseDone(response);
    response.end();
  });
  writeSettings(home, {
    profiles: [
      {
        id: 'cancel-mid-fixture',
        name: '流式取消验收模型',
        provider: 'openai-compatible',
        modelName: 'cancel-mid-fixture',
        baseURL: `${server.baseURL}/v1`,
        apiKeyEnv: 'KPBL_MIDFLIGHT_CANCEL_KEY',
        apiKey: 'test-only-midflight-cancel-credential',
        contextWindow: 32000,
      },
    ],
    defaultModel: 'cancel-mid-fixture',
  });
  const app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
  try {
    const page = await firstWindow(app);
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();
    await page.getByRole('textbox', { name: '发送消息' }).fill('cancel-mid-stream');
    await page.getByRole('button', { name: '发送', exact: true }).click();

    // 中途取消：首段已落屏且生成态在，点击停止后服务端连接立即关闭（close 计数）。
    await expect(page.getByText(/取消前已落屏。/)).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: '停止', exact: true }).click();
    await expect.poll(() => cancelled).toBe(1);
    await expect(page.getByRole('button', { name: '正在取消', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);

    // 放行已断开响应上的残留剧本，再发新消息：确认会话可继续，且取消后的残余文本不会落屏。
    gate.open();
    await page.getByRole('textbox', { name: '发送消息' }).fill('after-cancel');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByText('取消后继续可用。')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/取消后不应到达/)).toHaveCount(0);
    await stopDesktop(app);
  } finally {
    gate.open();
    await app.close().catch(() => {});
    await server.close();
    dispose();
  }
});
