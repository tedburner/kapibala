import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Hex } from '@kiturone/kapibala-protocol/noise';
import { parsePairingRoutes } from '@kiturone/kapibala-protocol/remote';
import { afterEach, describe, expect, it } from 'vitest';
import { MultiRouteCoordinator } from '../src/daemon/multi-route-listener.js';
import { RemoteHostStore } from '../src/main/remote/hosts.js';

const tempDirs: string[] = [];
function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kapibala-m3-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M3 桌面路由存储迁移与多线路共存协调', () => {
  it('RemoteHostStore 无损迁移 v1 hosts.json 到 v2 并按递增 revision 更新/撤销线路', () => {
    const home = makeTempHome();
    const remoteDir = path.join(home, '.kapibala', 'remote');
    fs.mkdirSync(remoteDir, { recursive: true });

    const staticKey = new Uint8Array(32).fill(9);
    const hostId = sha256Hex(staticKey);
    const keyB64 = Buffer.from(staticKey).toString('base64url');

    // 写入旧版 v1 hosts.json
    fs.writeFileSync(
      path.join(remoteDir, 'hosts.json'),
      JSON.stringify({
        version: 1,
        hosts: [
          {
            hostId,
            name: 'Workstation',
            url: 'ws://192.168.1.10:4100/kapibala',
            relayUrl: 'wss://relay.example.com',
            relayRouteId: 'abcdef1234567890',
            hostStaticKey: keyB64,
            pairedAt: 1000,
            lastSeenAt: 2000,
          },
        ],
      }),
      'utf8',
    );

    const store = new RemoteHostStore(home);
    const host = store.get(hostId);
    expect(host).toBeDefined();
    expect(host?.routes.lan?.url).toBe('ws://192.168.1.10:4100/kapibala');
    expect(host?.routes.relay?.routeId).toBe('abcdef1234567890');
    expect(host?.pairedAt).toBe(1000);

    // 过期或同 revision 必须忽略
    expect(
      store.updateRoutes(hostId, {
        revision: 0,
        tailscale: { url: 'wss://ws.tail.ts.net/kapibala', updatedAt: 3000 },
      }),
    ).toBeNull();

    // 严格递增 revision 更新：新增 Tailscale 且缺失 LAN 表示撤销 LAN
    const updated = store.updateRoutes(hostId, {
      revision: 1,
      tailscale: { url: 'wss://ws.tail.ts.net/kapibala', updatedAt: 3000 },
      relay: { url: 'wss://relay.example.com', routeId: 'abcdef1234567890', updatedAt: 3000 },
    });
    expect(updated).not.toBeNull();
    expect(updated?.routes.lan).toBeUndefined();
    expect(updated?.routes.tailscale?.url).toBe('wss://ws.tail.ts.net/kapibala');
    expect(updated?.hostId).toBe(hostId);
  });

  it('MultiRouteCoordinator 支持三线路共存、不自动开放未启用 LAN、网卡消失撤销与 v2 邀请签发', () => {
    const coord = new MultiRouteCoordinator();

    // 仅启用 Tailscale + Relay，绝不自动开放 LAN
    const snap1 = coord.applyConfig({
      tailscale: { enabled: true, publicUrl: 'wss://mac.tail1.ts.net/kapibala' },
      relay: { enabled: true, url: 'wss://relay.example.com', routeId: '1234567890abcdef' },
    });
    expect(snap1.revision).toBe(1);
    expect(snap1.lan).toBeUndefined();
    expect(snap1.tailscale?.url).toBe('wss://mac.tail1.ts.net/kapibala');
    expect(snap1.relay?.routeId).toBe('1234567890abcdef');

    // 再显式启用 LAN：三线路共存
    const snap2 = coord.applyConfig({
      lan: { enabled: true, bindIp: '192.168.50.8', port: 4433 },
      tailscale: { enabled: true, publicUrl: 'wss://mac.tail1.ts.net/kapibala' },
      relay: { enabled: true, url: 'wss://relay.example.com', routeId: '1234567890abcdef' },
    });
    expect(snap2.revision).toBe(2);
    expect(snap2.lan?.url).toBe('ws://192.168.50.8:4433/kapibala');

    // 签发 v2 三线路邀请，不含任何注册密钥
    const link = coord.issuePairingLink({
      keyBase64Url: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      codeBase64Url: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      name: 'Mac Mini',
    });
    expect(link).not.toContain('token=');
    const parsed = parsePairingRoutes(new URL(link).searchParams);
    expect(parsed.lan).toBe('ws://192.168.50.8:4433/kapibala');
    expect(parsed.tailscale).toBe('wss://mac.tail1.ts.net/kapibala');
    expect(parsed.relay?.routeId).toBe('1234567890abcdef');

    // LAN 网卡消失：仅撤销 LAN，保留 Tailscale 与 Relay
    const snap3 = coord.revokeRoute('lan');
    expect(snap3.revision).toBe(3);
    expect(snap3.lan).toBeUndefined();
    expect(snap3.tailscale?.url).toBe('wss://mac.tail1.ts.net/kapibala');
    expect(snap3.relay?.routeId).toBe('1234567890abcdef');
  });
});
