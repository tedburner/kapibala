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
import { replyText } from './support/sse.js';
import { expect, test } from './support/test.js';

const entry = path.resolve('.');

test('蜂群预览与取消不请求模型，确认后两位成员交付并由验证者独立复核', async () => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-e2e-swarm-tab-');

  let requests = 0;
  const modelServer = await startLocalServer(async (request, response) => {
    let body = '';
    request.setEncoding('utf8');
    for await (const chunk of request) body += chunk;
    requests++;
    const reply = body.includes('你是蜂群规划者')
      ? JSON.stringify({
          parallel: 2,
          workers: [
            { name: 'startup', brief: '查找启动入口', dependsOn: [] },
            { name: 'measure', brief: '核验性能', dependsOn: ['startup'] },
          ],
          acceptance: '报告延迟来源',
        })
      : body.includes('独立读取项目源码核实证据')
        ? JSON.stringify({ kind: 'approve', text: '两份报告已核对' })
        : body.includes('你是只读蜂群成员')
          ? JSON.stringify({ kind: 'submit', text: '已交付启动耗时报告' })
          : '蜂群测试会话已就绪。';
    replyText(response, reply, { id: `swarm-${requests}` });
  });

  writeSettings(home, {
    profiles: [
      {
        id: 'swarm-fixture',
        name: '蜂群测试模型',
        provider: 'openai-compatible',
        modelName: 'swarm-fixture',
        baseURL: `${modelServer.baseURL}/v1`,
        apiKeyEnv: 'KPBL_SWARM_FIXTURE_KEY',
        contextWindow: 64000,
        apiKey: 'test-only-swarm-credential',
      },
    ],
    defaultModel: 'swarm-fixture',
  });

  const app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
  try {
    const page = await firstWindow(app);
    const composer = page.getByRole('textbox', { name: '发送消息' });
    await expect(composer).toBeEnabled({ timeout: 15_000 });

    await composer.fill('准备蜂群测试会话');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByText('蜂群测试会话已就绪。')).toBeVisible({
      timeout: 15_000,
    });

    // 首条回复可见时宿主仍可能在收尾，等待对话退出执行态后再提交计划。
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeVisible();
    const before = requests;
    await page.keyboard.press('ControlOrMeta+6');
    const panel = page.getByRole('region', { name: '蜂群协作', exact: true });
    const button = (name: string | RegExp) => panel.getByRole('button', { name, exact: true });
    await panel.getByRole('textbox', { name: '协作目标' }).fill('核对项目启动耗时');
    await button('预览分工').click();
    await expect(button('确认启动')).toBeVisible();
    for (const name of [/^消息 · \d+$/, '成果', '成员']) {
      await button(name).click();
      await expect(button(name)).toHaveAttribute('aria-pressed', 'true');
    }
    await button('取消计划').click();
    await button('返回').click();
    await expect(button('确认启动')).toBeVisible();
    await button('取消计划').click();
    await button('确认停止').click();
    await expect(panel.getByText('已停止', { exact: true }).first()).toBeVisible();
    await expect(button('确认启动')).toHaveCount(0);
    expect(requests).toBe(before);

    await button('新计划').click();
    await panel.getByRole('textbox', { name: '协作目标' }).fill('核对启动报告');
    await button('预览分工').click();
    await button('确认启动').click();
    await expect(panel.getByText('待验收', { exact: true })).toBeVisible({ timeout: 15000 });
    await expect(button('打开成员会话')).toHaveCount(3);
    const delivery = page.getByRole('button', { name: /蜂群 · 待验收 · 两份报告已核对/ });
    await expect(delivery).toBeVisible();
    await delivery.click();
    await button('历史').click();
    await expect(panel.getByText('核对项目启动耗时', { exact: true })).toBeVisible();
    await button('当前运行').click();
    await button('成果').click();
    await expect(panel.getByText('已交付启动耗时报告', { exact: true })).toHaveCount(2);
    await expect(panel.getByText('两份报告已核对', { exact: true })).toBeVisible();
    expect(requests).toBe(before + 3);
    await button('新计划').click();
    await button('隔离开发').click();
    await expect(button('调用模型生成计划')).toBeDisabled();
    await button('自动组队').click();
    await panel.getByRole('textbox', { name: '协作目标' }).fill('分析耗时');
    await button('调用模型生成计划').click();
    await expect(panel.getByText('@measure', { exact: true })).toBeVisible();
    await expect(delivery).toHaveCount(0);
    await expect(panel.getByText('依赖 startup', { exact: true })).toBeVisible();
    await expect(button('确认启动')).toBeVisible();
    expect(requests).toBe(before + 4);
    await expect(panel.getByText(/计划模型 · swarm-fixture/).first()).toBeVisible();
    await button('修改分工').first().click();
    await panel.getByRole('textbox', { name: '成员任务' }).fill('独立核实入口');
    await button('更新分工并重新预览').click();
    await expect(panel.getByText('独立核实入口', { exact: true })).toBeVisible();
    await button('设置执行预算').click();
    await panel.getByRole('textbox', { name: 'Token 上限' }).fill('1');
    await button('更新预算并重新预览').click();
    await expect(panel.getByText('0 / 1 tokens', { exact: true })).toBeVisible();
    await button('确认启动').click();
    await expect(
      panel.getByText('执行预算不足，请检查预算和预留额度', { exact: true }),
    ).toBeVisible({ timeout: 15000 });
    expect(requests).toBe(before + 4);
  } finally {
    await stopDesktop(app);
    await modelServer.close();
    dispose();
  }
});
