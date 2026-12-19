import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { RemoteGrantStore } from '../src/main/remote/grants.js';
import { parsePairingLink } from '../src/main/remote/pairing-link.js';
import { RemoteServiceLink } from '../src/main/remote/service-link.js';
import { RemoteAccessService } from '../src/main/remote/service.js';
import { startWebSocketServer } from '../src/main/remote/websocket.js';

vi.mock('../src/main/remote/addresses.js', () => ({
  privateIpv4Addresses: () => ['192.168.1.24'],
}));
vi.mock('../src/main/remote/websocket.js', () => ({ startWebSocketServer: vi.fn() }));

const tailnetUrl = 'wss://host.example.ts.net/kapibala';
const relayUrl = 'wss://relay.example.org';

/** 使用独立的授权文件和真实链路代际，仅替换监听、隧道套接字及宿主应答，避免依赖本机网卡。 */
function setup() {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'kpbl-listener-'));
  onTestFinished(() => rmSync(homeDirectory, { recursive: true, force: true }));
  const grants = new RemoteGrantStore(homeDirectory);
  const link = new RemoteServiceLink(vi.fn());
  vi.spyOn(link, 'call').mockResolvedValue({});
  link.attach(
    { hostInstanceId: 'test-host', controlEpoch: 1 },
    {
      postMessage: vi.fn(),
      on: vi.fn(),
      start: vi.fn(),
      close: vi.fn(),
    },
  );
  const relay = Object.assign(new EventTarget(), { readyState: 1, send: vi.fn(), close: vi.fn() });
  const close = vi.fn(async () => {});
  vi.mocked(startWebSocketServer)
    .mockReset()
    .mockImplementation(async ({ host, port }) => {
      if (host === '192.168.1.24') throw new Error('EADDRINUSE');
      return { host, port, close };
    });
  const service = new RemoteAccessService({
    homeDirectory,
    listenPort: 47831,
    link,
    grants,
    hostName: 'test',
    relaySocketFactory: () => relay,
    workspaces: () => [],
    notify: vi.fn(),
    audit: vi.fn(),
  });
  onTestFinished(async () => {
    await service.stop();
    link.invalidate('TEST_DONE');
  });
  const invite = () => parsePairingLink(service.issueInvitation().invitation!.uri);
  return { grants, service, relay, close, invite };
}

it('宿主已附着后才装配共享服务，无需手动启用即可恢复已开启的监听', async () => {
  const { grants, service } = setup();
  grants.updateSharing({ enabled: true, tailnetUrl });
  service.start();
  await vi.waitFor(() => expect(service.status().enabled).toBe(true));
  expect(service.status().addresses).toEqual([tailnetUrl]);
  expect(startWebSocketServer).toHaveBeenCalledTimes(1);
});

it('可选 LAN 监听首次绑定失败时保持 Tailscale 共享且不发布失效的地址', async () => {
  const { grants, service, close, invite } = setup();
  grants.updateSharing({ tailnetUrl, allowLanAlongsideTailnet: true });
  await expect(service.enable()).resolves.toMatchObject({ enabled: true, addresses: [tailnetUrl] });
  expect(startWebSocketServer).toHaveBeenCalledWith(
    expect.objectContaining({ host: '192.168.1.24' }),
  );
  expect(close).not.toHaveBeenCalled();
  expect(grants.enabled).toBe(true);
  expect(invite().url).toBe(tailnetUrl);
});

it('Relay 收到注册确认才进入地址和邀请，断线撤销旧路由并推进修订', async () => {
  const { grants, service, relay, invite } = setup();
  grants.updateSharing({ tailnetUrl, relayUrl, relayToken: 'r'.repeat(48) });
  await service.enable();
  relay.dispatchEvent(new Event('open'));
  expect(service.status().relayState).toBe('connecting');
  expect.soft(service.status().addresses).toEqual([tailnetUrl]);
  expect.soft(invite().relayUrl).toBeUndefined();
  const pendingRevision = grants.routeRevision;

  relay.dispatchEvent(
    new MessageEvent('message', { data: JSON.stringify({ t: 'registered', v: 1 }) }),
  );
  expect(service.status().relayState).toBe('connected');
  expect(service.status().addresses).toContain(relayUrl);
  expect(invite().relayUrl).toBe(relayUrl);
  const connectedRevision = grants.routeRevision;
  expect.soft(connectedRevision).toBeGreaterThan(pendingRevision);

  relay.dispatchEvent(Object.assign(new Event('close'), { reason: 'TRANSPORT_CLOSED' }));
  expect(service.status().relayState).toBe('error');
  expect.soft(service.status().addresses).toEqual([tailnetUrl]);
  expect.soft(invite().relayUrl).toBeUndefined();
  expect.soft(grants.routeRevision).toBeGreaterThan(connectedRevision);
});
