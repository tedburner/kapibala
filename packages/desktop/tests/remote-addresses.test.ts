import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { RemoteGrantStore } from '../src/main/remote/grants.js';
import { parsePairingLink } from '../src/main/remote/pairing-link.js';
import type { RemoteServiceLink } from '../src/main/remote/service-link.js';
import { RemoteAccessService } from '../src/main/remote/service.js';
import { startWebSocketServer } from '../src/main/remote/websocket.js';

const addresses = vi.hoisted(() => [] as string[]);
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  networkInterfaces: () => ({
    en0: addresses.map((address) => ({ family: 'IPv4', address, internal: false })),
  }),
}));
vi.mock('../src/main/remote/websocket.js', () => ({
  startWebSocketServer: vi.fn(async ({ host, port }: { host: string; port: number }) => ({
    host,
    port,
    close: async () => {},
  })),
}));

it('离线启动后可重新检测网卡，签发只用实际绑定地址，网卡失效时清除旧邀请', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'kpbl-lan-'));
  const service = new RemoteAccessService({
    homeDirectory,
    listenPort: 47831,
    hostName: 'test',
    link: { generation: 1, call: async () => ({}) } as unknown as RemoteServiceLink,
    grants: new RemoteGrantStore(homeDirectory),
    workspaces: () => [],
    notify: () => {},
    audit: () => {},
  });
  try {
    addresses.push('127.0.0.1', '169.254.1.2', '8.8.8.8');
    await expect(service.enable()).rejects.toThrow('REMOTE_LAN_UNAVAILABLE');
    expect(startWebSocketServer).not.toHaveBeenCalled();
    expect(service.status()).toMatchObject({ enabled: false, invitation: null, addresses: [] });
    addresses.push('10.0.0.1');
    await service.enable();
    addresses.unshift('192.168.1.2');
    const invite = () => parsePairingLink(service.issueInvitation().invitation!.uri).url;
    expect(invite()).toBe('ws://10.0.0.1:47831/kapibala');
    addresses.pop();
    expect(invite).toThrow('REMOTE_LAN_UNAVAILABLE');
    expect(service.status().invitation).toBeNull();
    await service.disable();
    await service.enable();
    expect(invite()).toBe('ws://192.168.1.2:47831/kapibala');
    await service.disable();
    addresses.length = 0;
    const tailnetUrl = 'wss://host.example.ts.net/kapibala';
    await service.updateSharing({ tailnetUrl });
    await service.enable();
    expect(startWebSocketServer).toHaveBeenLastCalledWith(
      expect.objectContaining({ host: '127.0.0.1' }),
    );
    expect(invite()).toBe(tailnetUrl);
  } finally {
    await service.stop();
    rmSync(homeDirectory, { recursive: true, force: true });
  }
}, 20000);
