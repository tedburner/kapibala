/// <reference path="../src/renderer/global.d.ts" />
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ElectronApplication, expect, test } from '@playwright/test';
import { desktopLaunchEnv } from '../scripts/launch-env.mjs';
import { firstWindow, launchDesktop } from './desktop-app.js';

const entry = path.resolve('.');

async function stop(app: ElectronApplication) {
  const closed = app.waitForEvent('close', { timeout: 30_000 });
  await app.evaluate(({ app }) => app.quit()).catch(() => {});
  await closed;
}

/**
 * 远程访问入口的桌面回归：默认不监听、不写配对记录，并把无效邀请挡在设置页内。
 * 只覆盖 UI 与持久化边界；真实双机握手由 `packages/desktop/tests/remote-link.test.ts` 覆盖。
 */
test('远程访问设置页默认关闭共享，并拒绝无效邀请链接', async () => {
  const rawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-electron-remote-home-'));
  const home = fs.realpathSync.native(rawHome);
  const userData = path.join(home, 'desktop-state');
  fs.mkdirSync(path.join(home, '.kapibala'), { recursive: true });

  const app = await launchDesktop({
    args: [entry],
    env: desktopLaunchEnv(process.env, {
      KPBL_DESKTOP_E2E: '1',
      KPBL_DESKTOP_HOME: home,
      KPBL_DESKTOP_USER_DATA: userData,
    }),
  });

  try {
    const page = await firstWindow(app);
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();

    // 1. 设置中心 → 远程访问：共享默认关闭，未开启时不展示可连地址。
    await page.getByRole('button', { name: '打开设置' }).click();
    const settingsStage = page.getByRole('region', { name: '设置中心', exact: true });
    await expect(settingsStage).toBeVisible();
    await settingsStage.getByRole('tab', { name: '远程访问', exact: true }).click();

    const shareToggle = page.getByRole('switch', { name: '允许远程接入', exact: true });
    await expect(shareToggle).toBeVisible();
    await expect(shareToggle).not.toBeChecked();
    // 端口行与共享状态行都会给出「未监听」，这里只确认至少出现过一次。
    await expect(page.getByText('未监听', { exact: true }).first()).toBeVisible();

    // 2. 连接其他电脑：空列表 + 非法链接被拒，且不写入任何配对记录。
    await expect(page.getByText('还没有连接过其他电脑。', { exact: true })).toBeVisible();
    const linkInput = page.getByLabel('kapibala://pair?...', { exact: true });
    await linkInput.fill('https://example.com/pair');
    await page.getByRole('button', { name: '配对', exact: true }).click();
    // 错误行会把原因拼在「远程访问操作失败：」之后，因此按原因子串匹配。
    await expect(page.getByText(/邀请链接无效，请重新复制完整链接。/)).toBeVisible();

    // 公网地址同样被拒：明文直连只允许私网 IPv4。
    const key = Buffer.alloc(32, 1).toString('base64url');
    const code = Buffer.alloc(32, 2).toString('base64url');
    await linkInput.fill(`kapibala://pair?host=8.8.8.8&port=47831&key=${key}&code=${code}`);
    await page.getByRole('button', { name: '配对', exact: true }).click();
    await expect(page.getByText(/首版直连只支持局域网私网 IPv4 地址。/)).toBeVisible();

    expect(fs.existsSync(path.join(home, '.kapibala', 'remote', 'hosts.json'))).toBe(false);

    await stop(app);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});
