/// <reference path="../src/renderer/global.d.ts" />
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ElectronApplication, expect, test } from '@playwright/test';
import { desktopLaunchEnv } from '../scripts/launch-env.mjs';
import { RemoteGrantStore } from '../src/main/remote/grants.js';
import { RemoteHostStore } from '../src/main/remote/hosts.js';
import { loadRemoteIdentity } from '../src/main/remote/identity.js';
import type { RemoteServiceLink } from '../src/main/remote/service-link.js';
import { RemoteAccessService } from '../src/main/remote/service.js';
import type { RemoteHostRequest } from '../src/shared/remote-contracts.js';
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
    await expect(page.getByText(/请使用局域网私网 IPv4 或 Tailscale WSS 地址。/)).toBeVisible();

    await expect(linkInput).toHaveValue(/8\.8\.8\.8/);
    expect(fs.existsSync(path.join(home, '.kapibala', 'remote', 'hosts.json'))).toBe(false);

    const address = page.getByRole('textbox', { name: 'Tailscale WSS 地址' });
    await address.fill('wss://host.example.ts.net/kapibala');
    await page.getByRole('button', { name: '保存地址' }).click();
    await shareToggle.click();
    await expect(shareToggle).toBeChecked();
    await expect(address).toBeDisabled();
    await page.getByRole('button', { name: '生成邀请码', exact: true }).click();
    await expect(page.getByRole('img', { name: '用手机扫描邀请二维码' })).toBeVisible();
    await expect(page.getByText(/kapibala:\/\/pair\?wss=/)).toBeVisible();
    await shareToggle.click();
    await expect(shareToggle).not.toBeChecked();
    await stop(app);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('打开、刷新和关闭独立远程窗口均保留本机控制链路', async () => {
  const rawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-electron-remote-home-'));
  const home = fs.realpathSync.native(rawHome);
  const userData = path.join(home, 'desktop-state');
  fs.mkdirSync(path.join(home, '.kapibala'), { recursive: true });

  const { guest, service, sent, subscriptions } = await loopback(home);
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

    const probe = () =>
      page.evaluate(async () => {
        const workspace = await window.kapibala.workspace.openDefault();
        await window.kapibala.session.list(workspace.id);
        return workspace.id;
      });
    const id = await probe();
    const opened = app.waitForEvent('window');
    await page.evaluate((key) => window.kapibala.remote.openWindow(key), guest.hostId);
    const remote = await opened;
    await expect(remote.locator('.kpbl-remote-root')).toBeVisible();
    expect(await probe()).toBe(id);
    await remote.getByRole('button', { name: '下一页' }).click();
    await remote.getByText('会话 31', { exact: true }).click();
    const composer = remote.getByRole('textbox', { name: '输入要发送到主机的内容…' });
    await expect(composer).toBeEnabled();
    await remote.getByRole('button', { name: '加载更早消息' }).click();
    await expect.poll(() => subscriptions.length).toBe(2);
    await expect(remote.getByRole('button', { name: '加载更早消息' })).toHaveCount(0);
    await expect(composer).toBeEnabled();
    await remote.getByLabel('模型', { exact: true }).click();
    await remote.getByText('测试模型', { exact: true }).last().click();
    await composer.fill('first');
    await remote.getByRole('button', { name: '发送', exact: true }).click();
    await expect(composer).toHaveValue('');
    expect(sent[0]).toMatchObject({ text: 'first', modelId: 'test' });
    await composer.fill('next');
    await remote.getByRole('button', { name: '发送', exact: true }).click();
    await expect(composer).toHaveValue('');
    expect(sent[1]).not.toHaveProperty('modelId');
    await remote.getByRole('button', { name: '重新连接' }).click();
    await expect.poll(() => subscriptions.length).toBe(3);
    await expect(composer).toBeEnabled();
    await composer.fill('again');
    await remote.getByRole('button', { name: '发送', exact: true }).click();
    await expect(composer).toHaveValue('');
    expect(sent[2]).toMatchObject({ text: 'again', subscriptionId: subscriptions[2] });
    expect(subscriptions[1]).not.toBe(subscriptions[0]);
    await remote.reload();
    await expect(remote.locator('.kpbl-remote-root')).toBeVisible();
    expect(await probe()).toBe(id);
    await remote.close();
    expect(await probe()).toBe(id);
    await stop(app);
  } finally {
    await service.stop();
    await app.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/** 本机回环使用真实握手与窗口桥接，仅替换业务端口，模型请求只记录参数。 */
async function loopback(home: string) {
  const host = path.join(home, 'host');
  fs.mkdirSync(host, { recursive: true });
  const grants = new RemoteGrantStore(host);
  grants.updateSharing({
    workspaces: ['ws'],
    canSend: true,
    tailnetUrl: 'wss://host.example.ts.net/kapibala',
  });
  grants.pairDevice({
    deviceKey: loadRemoteIdentity(home).deviceKey,
    deviceName: 'desktop',
    workspaces: ['ws'],
  });
  const sent: unknown[] = [];
  const subscriptions: string[] = [];
  const link = {
    generation: { hostInstanceId: 'fixture', controlEpoch: 1 },
    subscribe: () => () => {},
    async call(request: RemoteHostRequest) {
      if (request.kind === 'bind') return { status: 'authorized', grantGeneration: 1 };
      if (request.kind !== 'call') return {};
      const params = request.params as { page: number; conversationId: string };
      switch (request.method) {
        case 'workspace.list':
          return { workspaces: [{ id: 'ws', name: '测试' }] };
        case 'model.list':
          return { models: [{ id: 'test', name: '测试模型' }], revision: 'a'.repeat(64) };
        case 'session.list':
          return {
            page: params.page,
            total: 31,
            pages: 2,
            items: Array.from({ length: params.page === 1 ? 30 : 1 }, (_, i) => {
              const n = String((params.page - 1) * 30 + i + 1);
              return { title: `会话 ${n}`, conversationId: n };
            }),
          };
        case 'session.attach': {
          const subscriptionId = randomUUID();
          subscriptions.push(subscriptionId);
          return {
            subscriptionId,
            conversationId: params.conversationId,
            workspaceId: 'ws',
            sequence: 0,
            approvals: [],
            messages: [],
            pendingMessages: [],
            order: [],
            notices: [],
            truncated: subscriptions.length === 1,
            ...(subscriptions.length === 1 ? { historyCursor: 'stale' } : {}),
          };
        }
        case 'session.history':
          throw new Error('HISTORY_STALE');
        case 'message.send':
          sent.push(request.params);
          return { phase: 'idle' };
        default:
          return {};
      }
    },
  };
  const service = new RemoteAccessService({
    homeDirectory: host,
    listenPort: 0,
    link: link as unknown as RemoteServiceLink,
    grants,
    hostName: 'fixture',
    workspaces: () => [],
    notify: () => {},
    audit: () => {},
  });
  service.start();
  const status = await service.enable();
  const guest = new RemoteHostStore(home).upsert({
    name: 'loopback',
    url: `ws://127.0.0.1:${status.port}/kapibala`,
    hostStaticKey: loadRemoteIdentity(host).staticPublicKey,
  });
  return { guest, service, sent, subscriptions };
}
