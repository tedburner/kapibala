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

test('打包态 kapibala-app:// 窗口经两步同步注票直连 Local Daemon 回环 WS 并完成 Timeline 订阅', async () => {
  const rawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-electron-daemon-home-'));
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

    // 1. 确认打包态窗口运行在应用独占自定义协议源，而非 file:// 或 null
    const origin = await page.evaluate(() => window.location.origin);
    expect(origin).toBe('kapibala-app://renderer');

    // 2. 经受控 preload 触发两步同步注票（页面永不接触票据），再标准 new WebSocket(url) 建连
    const result = await page.evaluate(async () => {
      const bridge = (
        window as unknown as {
          kapibalaDaemon: { prepareLocalConnect(): Promise<{ url: string }> };
        }
      ).kapibalaDaemon;
      const { url } = await bridge.prepareLocalConnect();

      const openAndQuery = (targetUrl: string) =>
        new Promise<{ opened: boolean; ping?: unknown; sub?: unknown; fetch?: unknown }>(
          (resolve) => {
            const ws = new WebSocket(targetUrl);
            const replies = new Map<string, unknown>();
            ws.onopen = () => {
              ws.send(JSON.stringify({ id: '1', method: 'daemon.ping', params: {} }));
              ws.send(
                JSON.stringify({
                  id: '2',
                  method: 'timeline.subscribe',
                  params: { sessionId: 'e2e-session-1', mode: 'live' },
                }),
              );
            };
            ws.onmessage = (ev) => {
              const msg = JSON.parse(String(ev.data)) as {
                id: string;
                ok: boolean;
                result?: unknown;
              };
              replies.set(msg.id, msg);
              if (msg.id === '2' && msg.ok) {
                const subId = (msg.result as { subscriptionId: string }).subscriptionId;
                ws.send(
                  JSON.stringify({
                    id: '3',
                    method: 'timeline.fetch',
                    params: { subscriptionId: subId, sessionId: 'e2e-session-1' },
                  }),
                );
              }
              if (replies.has('1') && replies.has('2') && replies.has('3')) {
                ws.close();
                resolve({
                  opened: true,
                  ping: replies.get('1'),
                  sub: replies.get('2'),
                  fetch: replies.get('3'),
                });
              }
            };
            ws.onerror = () => resolve({ opened: false });
            ws.onclose = () => {
              if (!replies.has('1')) resolve({ opened: false });
            };
          },
        );

      const first = await openAndQuery(url);
      // 未重新备票直接二次重连必须被 onBeforeSendHeaders 拒绝（单次消费防重放）
      const replay = await openAndQuery(url);
      // 携带查询串的请求也必须被拒绝
      const withQuery = await openAndQuery(`${url}?spoof=1`);
      return { url, first, replay, withQuery };
    });

    expect(result.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/local$/);
    expect(result.first.opened).toBe(true);
    expect((result.first.ping as { ok: boolean; result: { role: string } }).ok).toBe(true);
    expect((result.first.ping as { result: { role: string } }).result.role).toBe('local');
    expect((result.first.fetch as { ok: boolean; result: { mode: string } }).result.mode).toBe(
      'reset',
    );
    expect(result.replay.opened).toBe(false);
    expect(result.withQuery.opened).toBe(false);
  } finally {
    await stop(app);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
