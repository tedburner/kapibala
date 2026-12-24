/// <reference path="../src/renderer/global.d.ts" />
import fs from 'node:fs';
import path from 'node:path';
import { firstWindow, launchDesktop } from './desktop-app.js';
import { createIsolatedHome, desktopEnvironment, stopDesktop } from './support/desktop.js';
import { expect, test } from './support/test.js';

const entry = path.resolve('.');

/**
 * v0.1.15 新增三张设置页（额度池与视觉桥、外部通道、隐私脱敏）真实 Electron E2E 回归：
 * 验证页面可正常切换渲染、本地试测沙盒可用、表单校验阻断不完整启用。
 */
test('v0.1.15 三张设置页正常渲染、离线脱敏试测与通道参数校验生效', async () => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-electron-v0115-home-');
  fs.mkdirSync(path.join(home, '.kapibala'), { recursive: true });

  const app = await launchDesktop({
    args: [entry],
    env: desktopEnvironment(home, userData),
  });

  try {
    const page = await firstWindow(app);
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();

    // 打开设置页
    await page.getByRole('button', { name: '打开设置', exact: true }).click();

    // 1. 额度池与视觉桥
    await page.getByRole('tab', { name: '额度池与视觉桥' }).click();
    const poolPage = page.getByTestId('settings-pool-vision-page');
    await expect(poolPage).toBeVisible();
    await expect(poolPage.getByText('多账号额度池与自动故障转移')).toBeVisible();
    await expect(poolPage.getByText('Vision Bridge 视觉桥')).toBeVisible();

    // 2. 外部通道：开启飞书开关但不填 App ID 时必须被前端校验拦截
    await page.getByRole('tab', { name: '外部通道' }).click();
    const channelsPage = page.getByTestId('settings-channels-page');
    await expect(channelsPage).toBeVisible();
    await channelsPage.getByRole('switch', { name: '启用飞书长连接桥接' }).click();
    await channelsPage.getByRole('button', { name: '保存飞书配置' }).click();
    await expect(channelsPage.getByText('启用飞书桥接前必须填写 App ID。')).toBeVisible();

    // 3. 隐私脱敏：离线试测沙盒零联网返回脱敏与无损回填对照结果
    await page.getByRole('tab', { name: '隐私脱敏' }).click();
    const privacyPage = page.getByTestId('settings-privacy-page');
    await expect(privacyPage).toBeVisible();
    await privacyPage.getByRole('button', { name: '本地试测（零联网）' }).click();
    await expect(privacyPage.getByText('发往模型的脱敏结果')).toBeVisible();
    await expect(privacyPage.getByText('本地无损回填结果')).toBeVisible();
  } finally {
    await stopDesktop(app);
    dispose();
  }
});
