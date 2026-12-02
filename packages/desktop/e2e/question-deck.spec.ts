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

test('底部输入坞内联澄清提问叠卡 QuestionDeck：在 Plan 模式下点选预设项、填写补充说明并提交完成回合', async () => {
  const rawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-e2e-question-deck-'));
  const home = fs.realpathSync.native(rawHome);
  const userData = path.join(home, 'desktop-state');

  let requestStep = 0;
  const modelServer = http.createServer(async (request, response) => {
    let rawBody = '';
    for await (const chunk of request) {
      rawBody += String(chunk);
    }
    requestStep += 1;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });

    if (requestStep === 1) {
      response.end(
        `data: ${JSON.stringify({
          id: 'q-e2e-1',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_e2e_ask_1',
                    type: 'function',
                    function: {
                      name: 'ask_question',
                      arguments: JSON.stringify({
                        questions: [
                          {
                            id: 'storage_engine',
                            header: '持久化引擎',
                            question: '请选择会话存储实现方式：',
                            options: [
                              { label: 'JSONL 追加流', description: '零外部原生依赖且崩溃安全' },
                              { label: 'SQLite WAL', description: '单文件事务索引' },
                            ],
                          },
                        ],
                      }),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\ndata: ${JSON.stringify({
          id: 'q-e2e-1',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
        })}\n\ndata: [DONE]\n\n`,
      );
      return;
    }

    const parsed = JSON.parse(rawBody) as {
      messages?: Array<{ role: string; content?: string }>;
    };
    const toolMsg = (parsed.messages ?? []).find((m) => m.role === 'tool');
    const toolPayload = toolMsg?.content ? JSON.parse(toolMsg.content) : {};
    const selected = toolPayload?.answers?.storage_engine?.selectedLabels?.join(',') ?? '';
    const custom = toolPayload?.answers?.storage_engine?.customText ?? '';

    response.end(
      `data: ${JSON.stringify({
        id: 'q-e2e-2',
        choices: [
          {
            index: 0,
            delta: {
              content: `规划已锁定方案：${selected}（备注：${custom}）。`,
            },
            finish_reason: null,
          },
        ],
      })}\n\ndata: ${JSON.stringify({
        id: 'q-e2e-2',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 180, completion_tokens: 30, total_tokens: 210 },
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
          id: 'question-e2e-fixture',
          name: '澄清卡片测试模型',
          provider: 'openai-compatible',
          modelName: 'question-e2e-fixture',
          baseURL: `http://127.0.0.1:${modelPort}/v1`,
          apiKeyEnv: 'KPBL_QUESTION_E2E_KEY',
          apiKey: 'test-only-question-e2e-key',
          contextWindow: 64000,
        },
      ],
      defaultModel: 'question-e2e-fixture',
      permissionMode: 'Plan',
    }),
  );

  const app = await electron.launch({ args: [entry], env: environment(home, userData) });
  try {
    const page = await firstWindow(app);
    const composer = page.getByRole('textbox', { name: '发送消息' });
    await expect(composer).toBeEnabled();

    await composer.fill('帮我规划本地存储方案');
    await page.getByRole('button', { name: '发送', exact: true }).click();

    const deck = page.getByRole('region', { name: '待回答澄清问题', exact: true });
    await expect(deck).toBeVisible({ timeout: 15_000 });
    await expect(deck.getByText('持久化引擎')).toBeVisible();
    await expect(deck.getByText('请选择会话存储实现方式：')).toBeVisible();

    const optionRadio = deck.getByRole('radio', { name: /JSONL 追加流/ });
    await optionRadio.click();
    await expect(optionRadio).toHaveAttribute('aria-checked', 'true');

    const customInput = deck.getByRole('textbox', { name: '其他（补充说明）', exact: true });
    await customInput.fill('需开启分支投影');

    await deck.getByRole('button', { name: '提交回答', exact: true }).click();

    await expect(deck).toHaveCount(0);
    await expect(
      page.getByText('规划已锁定方案：JSONL 追加流（备注：需开启分支投影）。'),
    ).toBeVisible({ timeout: 15_000 });
  } finally {
    await stop(app);
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    fs.rmSync(rawHome, { recursive: true, force: true });
  }
});
