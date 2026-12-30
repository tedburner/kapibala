/// <reference path="../src/renderer/global.d.ts" />
import fs from 'node:fs';
import path from 'node:path';
import { firstWindow, launchDesktop } from './desktop-app.js';
import {
  createIsolatedHome,
  desktopEnvironment,
  stopDesktop,
  testArtifacts,
  writeSettings,
} from './support/desktop.js';
import { expect, test } from './support/test.js';

const entry = path.resolve('.');

test('助手 Bots 工作台：模板创建、启用、外部通道绑定解绑、脱敏导出、窄窗布局与归档确认', async ({
  baseURL: _,
}, testInfo) => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-bots-e2e-');
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  writeSettings(home, {
    permissionMode: 'Approval',
    profiles: [
      {
        id: 'fixture',
        name: '离线测试模型',
        provider: 'openai-compatible',
        modelName: 'fixture',
        baseURL: 'http://127.0.0.1:1/v1',
        apiKeyEnv: 'FIXTURE_KEY',
        apiKey: 'test-only-bots-cred',
        contextWindow: 32000,
      },
    ],
    defaultModel: 'fixture',
  });

  const app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
  try {
    const page = await firstWindow(app);
    // 通过真实 UI 注册并授信物理项目工作区（默认空间位于 .kapibala 下，Bot 禁止直接绑定）
    await app.evaluate(({ dialog }, selection) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selection] });
    }, repo);
    await page.getByRole('button', { name: /会话空间：|选择空间/ }).click();
    await page.getByRole('menuitem', { name: '新建项目' }).click();
    const creation = page.getByRole('dialog', { name: '创建项目', exact: true });
    await creation.getByRole('textbox', { name: '项目名称', exact: true }).fill('Bots 项目');
    await creation.getByRole('button', { name: '选择文件夹', exact: true }).click();
    await creation.getByRole('button', { name: '创建项目', exact: true }).click();
    await page
      .getByRole('dialog', { name: '信任此文件夹吗？', exact: true })
      .getByRole('button', { name: '信任文件夹并创建', exact: true })
      .click();
    await expect(page.getByRole('button', { name: '会话空间：Bots 项目' })).toBeVisible();

    await page.getByRole('button', { name: '助手 Bots', exact: true }).click();
    await expect(page.getByText('新建项目助手')).toBeVisible();

    // 使用内置模板填充并创建（默认暂停）
    await page.getByRole('button', { name: 'CI 诊断', exact: true }).click();
    await page.getByRole('button', { name: '创建助手', exact: true }).click();
    await expect(page.getByText('已暂停 · Plan')).toBeVisible();

    // 启用助手
    await page.getByRole('button', { name: '启用', exact: true }).click();
    await expect(page.getByText('已启用 · Plan')).toBeVisible();

    // 切换到设置页：绑定并解绑外部通道，验证脱敏模板导出
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByLabel('聊天 ID').fill('oc_e2e_chat');
    await page.getByRole('button', { name: '绑定通道', exact: true }).click();
    await expect(page.getByText('feishu · oc_e2e_chat（整聊） · 只读问答')).toBeVisible();

    await page.getByRole('button', { name: '解绑', exact: true }).click();
    await expect(page.getByText('feishu · oc_e2e_chat（整聊） · 只读问答')).toHaveCount(0);

    await page.getByRole('button', { name: '导出脱敏模板 JSON', exact: true }).click();
    const exported = page.locator('pre').first();
    await expect(exported).toContainText('"schemaVersion": 1');
    const exportedText = await exported.textContent();
    expect(exportedText).not.toContain(home);

    // 窄窗口布局与长文本折行核验 + 实机截图留证
    await page.setViewportSize({ width: 820, height: 640 });
    const dialog = page.getByRole('dialog', { name: '项目工作台', exact: true });
    await expect(dialog).toBeVisible();
    const overflow = await dialog.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(4);
    const shotDir = testArtifacts(testInfo);
    await page.screenshot({ path: path.join(shotDir, 'bots-workbench-narrow.png') });

    // 归档需二次确认
    await page.getByRole('button', { name: '归档助手', exact: true }).click();
    await page.getByRole('button', { name: '确认归档', exact: true }).click();
    await expect(page.getByText('助手已归档，历史记录仍可查看。')).toBeVisible();
  } finally {
    await stopDesktop(app);
    dispose();
  }
});
