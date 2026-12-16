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

    // 底栏直接发起配对，拒绝无效链接后仍可编辑，关闭弹窗不保留邀请内容。
    const hosts = page
      .locator('.kpbl-rail-footer')
      .getByRole('button', { name: '主机', exact: true });
    await hosts.click();
    const panel = page.getByRole('region', { name: '主机', exact: true });
    await expect(panel.getByText('本机', { exact: true })).toBeVisible();
    await panel.getByRole('button', { name: '添加主机' }).click();
    const chooser = page.getByRole('dialog', { name: '添加连接' });
    const paste = chooser.getByRole('button', { name: /粘贴配对链接/ });
    const invite = chooser.getByRole('button', { name: /邀请设备连接本机/ });
    await expect(paste).toBeFocused();
    await expect(invite).toBeVisible();
    await chooser.screenshot({
      path: path.resolve('../../.workbuddy/desktop-stage-e/host-methods.png'),
    });
    await paste.click();
    const add = page.getByRole('dialog', { name: '粘贴配对链接' });
    const input = add.getByRole('textbox', { name: '邀请链接' });
    await expect(input).toBeFocused();
    await page.screenshot({ path: path.resolve('../../.workbuddy/desktop-stage-e/add-host.png') });
    await input.fill('https://example.com/pair');
    await input.press('Enter');
    await expect(add.getByRole('alert')).toHaveText('邀请链接无效，请重新复制完整链接。');
    await expect(input).toBeEditable();
    await add.getByRole('button', { name: '关闭' }).click();
    await expect(add).toBeHidden();
    await hosts.click();
    await panel.getByRole('button', { name: '添加主机' }).click();
    await invite.click();
    const local = page.getByRole('dialog', { name: '邀请设备连接本机' });
    const sharing = local.getByRole('switch', { name: '允许远程接入' });
    const statusStarted = Date.now();
    const statusProbe = await page.evaluate(async () => {
      try {
        const status = await Promise.race([
          window.kapibala.remote.status(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('DEBUG_TIMEOUT')), 12000),
          ),
        ]);
        return { ok: true, enabled: status.enabled, hasFingerprint: Boolean(status.fingerprint) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    });
    try {
      console.log(
        'DEBUG_ACL_LOG',
        fs.readFileSync(path.join(os.tmpdir(), 'kpbl-acl-debug.log'), 'utf8').slice(-4000),
      );
    } catch {
      /* 没有诊断日志时忽略。 */
    }
    console.log('DEBUG_REMOTE_STATUS', Date.now() - statusStarted, JSON.stringify(statusProbe));
    await expect(sharing).toBeEnabled({ timeout: 15000 });
    await expect(sharing).not.toBeChecked();
    await expect(local.getByRole('button', { name: '生成邀请码' })).toBeHidden();
    await local.screenshot({
      path: path.resolve('../../.workbuddy/desktop-stage-e/host-invite.png'),
    });
    await local.getByRole('button', { name: '返回' }).click();
    await paste.click();
    await expect(input).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(add).toBeHidden();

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

    const all = page.getByRole('switch', { name: '共享全部可信工作区', exact: true });
    const individual = page.getByRole('switch', { name: '允许访问 默认空间', exact: true });
    await expect(all).not.toBeChecked();
    await individual.click();
    await expect(individual).toBeChecked();
    await all.click();
    await expect(all).toBeChecked();
    await expect(individual).toBeHidden();
    expect(
      await page.evaluate(async () => (await window.kapibala.remote.status()).sharing),
    ).toMatchObject({
      enabled: false,
      allWorkspaces: true,
      canSend: false,
      canApprove: false,
    });
    await all.click();
    await expect(individual).toBeChecked();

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

    await page.getByText('高级', { exact: true }).click();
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

    // 复用已保存的 Tailscale 端点，仅在本地回环监听。测试不复制或截图有效凭据。
    await settingsStage.getByRole('button', { name: '返回工作台', exact: true }).click();
    await hosts.click();
    await panel.getByRole('button', { name: '添加主机' }).click();
    await invite.click();
    await expect(sharing).not.toBeChecked();
    await sharing.click();
    await local.getByRole('button', { name: '生成邀请码' }).click();
    await expect(local.getByRole('img', { name: '用手机扫描邀请二维码' })).toBeVisible();
    await expect(local.getByRole('button', { name: '复制邀请链接' })).toBeEnabled();
    await sharing.click();
    await expect(sharing).not.toBeChecked();
    await expect(local.getByRole('img')).toBeHidden();
    await local.getByRole('button', { name: '远程访问设置' }).click();
    await expect(settingsStage.getByRole('tab', { name: '远程访问' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await stop(app);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('同窗口切换主机时释放订阅、核对在途消息并保留本机控制链路', async () => {
  const rawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-electron-remote-home-'));
  const home = fs.realpathSync.native(rawHome);
  const userData = path.join(home, 'desktop-state');
  fs.mkdirSync(path.join(home, '.kapibala'), { recursive: true });

  const { guest, service, sent, subscriptions, detached, queried, completeSend } =
    await loopback(home);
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
    const readyStarted = Date.now();
    try {
      await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled({
        timeout: 15000,
      });
    } catch (error) {
      const snapshot = await page.evaluate(() => ({
        url: location.href,
        text: document.body.innerText.slice(0, 200),
      }));
      console.log('DEBUG_DESKTOP_START', Date.now() - readyStarted, JSON.stringify(snapshot));
      throw error;
    }

    const probe = () =>
      page.evaluate(async () => {
        const workspace = await window.kapibala.workspace.openDefault();
        await window.kapibala.session.list(workspace.id);
        return workspace.id;
      });
    const id = await probe();
    const hosts = page.getByRole('button', { name: '主机', exact: true });
    await hosts.click();
    const panel = page.getByRole('region', { name: '主机', exact: true });
    const host = panel.getByRole('button', { name: new RegExp(guest.name) });
    // 启动后后台自动连接已配对主机，主机列表直接反映在线状态与传输路径。
    const hostnameBytes = Buffer.byteLength(os.hostname());
    await expect
      .poll(
        async () => {
          const state = await page.evaluate(async () => {
            const list = await window.kapibala.remote.hosts();
            const item = list.hosts.find((entry) => entry.name === 'loopback');
            return item ? `${item.phase}:${item.reason ?? ''}` : 'missing';
          });
          return `${state}|hostnameBytes=${hostnameBytes}`;
        },
        { timeout: 5000 },
      )
      .toBe(`connected:|hostnameBytes=${hostnameBytes}`);
    await expect(host).toContainText('已连接');
    await expect(host).toContainText('经由局域网');
    await page.screenshot({ path: path.resolve('../../.workbuddy/desktop-stage-e/host-menu.png') });
    await host.click();
    // 切换主机在当前主窗口内完成，不再新开独立窗口。
    await expect(page.locator('.kpbl-remote-root')).toBeVisible();
    expect(app.windows()).toHaveLength(1);
    expect(await probe()).toBe(id);
    await expect(panel).toBeHidden();
    await page.getByRole('button', { name: '下一页' }).click();
    await page.getByText('会话 31', { exact: true }).click();
    const composer = page.getByRole('textbox', { name: '发送消息' });
    await expect(composer).toBeEnabled();
    await page.getByRole('button', { name: '加载更早消息' }).click();
    await expect.poll(() => subscriptions.length).toBe(2);
    await expect(page.getByRole('button', { name: '加载更早消息' })).toHaveCount(0);
    await expect(composer).toBeEnabled();
    await page.getByRole('button', { name: /当前会话模型|新对话模型或代理/ }).click();
    await page
      .getByRole('listbox', { name: '可用模型列表' })
      .getByText('测试模型', { exact: true })
      .click();
    await composer.fill('first');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(composer).toHaveValue('');
    expect(sent[0]).toMatchObject({ text: 'first', modelId: 'test' });
    await composer.fill('next');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(composer).toHaveValue('');
    expect(sent[1]).toMatchObject({ text: 'next', modelId: 'test' });
    await page.getByRole('button', { name: '重新连接' }).click();
    await expect.poll(() => subscriptions.length).toBe(3);
    await expect(composer).toBeEnabled();
    await composer.fill('again');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(composer).toHaveValue('');
    expect(sent[2]).toMatchObject({ text: 'again', subscriptionId: subscriptions[2] });
    expect(subscriptions[1]).not.toBe(subscriptions[0]);
    await expect(page.locator('.kpbl-remote-header')).toContainText('经由局域网');
    await composer.fill('pending');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => sent.length).toBe(4);
    await page.getByRole('button', { name: '打开设置' }).click();
    await expect.poll(() => detached).toContain(subscriptions[2]);
    await page.getByRole('button', { name: '返回工作台' }).click();
    await page.getByRole('button', { name: '下一页' }).click();
    await page.getByText('会话 31', { exact: true }).click();
    await expect.poll(() => queried).toEqual([(sent[3] as { operationId: string }).operationId]);
    await expect(composer).toBeEnabled();
    completeSend();
    expect(sent).toHaveLength(4);
    await page.getByRole('button', { name: '返回本机' }).click();
    await expect.poll(() => detached).toContain(subscriptions[3]);
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();
    expect(await probe()).toBe(id);
    await hosts.click();
    await expect(host).toContainText('已连接');
    await panel.getByRole('button', { name: '远程访问设置' }).click();
    await expect(page.getByRole('tab', { name: '远程访问' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.getByText(guest.name, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '切换', exact: true }).click();
    await expect(page.locator('.kpbl-remote-root')).toBeVisible();
    await page.getByRole('button', { name: '打开设置' }).click();
    await page.getByRole('button', { name: '移除配对' }).click();
    await expect(page.getByText('还没有连接过其他电脑。', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '返回工作台' }).click();
    await expect(page.getByRole('textbox', { name: '发送消息' })).toBeEnabled();
    await expect(page.locator('.kpbl-remote-root')).toHaveCount(0);
    await stop(app);
  } finally {
    completeSend();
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
  const detached: string[] = [];
  const queried: string[] = [];
  let completeSend!: () => void;
  const pending = new Promise<void>((resolve) => {
    completeSend = resolve;
  });
  const link = {
    generation: { hostInstanceId: 'fixture', controlEpoch: 1 },
    subscribe: () => () => {},
    async call(request: RemoteHostRequest) {
      if (request.kind === 'bind') return { status: 'authorized', grantGeneration: 1 };
      if (request.kind !== 'call') return {};
      const params = request.params as {
        page: number;
        conversationId: string;
        subscriptionId: string;
        operationId: string;
        text: string;
      };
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
        case 'session.detach':
          detached.push(params.subscriptionId);
          return {};
        case 'operation.get':
          queried.push(params.operationId);
          return { status: 'accepted' };
        case 'message.send':
          sent.push(request.params);
          if (params.text === 'pending') await pending;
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
  return { guest, service, sent, subscriptions, detached, queried, completeSend };
}
