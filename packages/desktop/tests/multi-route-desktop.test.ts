import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Hex } from '@kiturone/kapibala-protocol/noise';
import { parsePairingRoutes } from '@kiturone/kapibala-protocol/remote';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as addresses from '../src/main/remote/addresses.js';
import { currentRoutes } from '../src/main/remote/authorized-peer.js';
import { RemoteHostStore } from '../src/main/remote/hosts.js';
import { projectRemoteStatus } from '../src/main/remote/service-status.js';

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

  it('实际发布的三线路快照与邀请保持一致，未授权或消失的网卡不进入路由集', () => {
    const lanServer = { host: '192.168.50.8', port: 4433, close: async () => {} };
    const network = vi.spyOn(addresses, 'privateIpv4Addresses').mockReturnValue([lanServer.host]);
    const relay = { relayUrl: 'wss://relay.example.com', relayRouteId: '1234567890abcdef' };
    const sharing = {
      ...relay,
      tailnetUrl: 'wss://mac.tail1.ts.net/kapibala',
      enabled: true,
      allWorkspaces: false,
      workspaces: [],
      canSend: false,
      canApprove: false,
      allowLanAlongsideTailnet: false,
    };
    const grants = { sharing, routeRevision: 1, relayRoute: () => relay };
    const server = { ...lanServer, host: '127.0.0.1' };
    const snapshot = () =>
      currentRoutes({ deps: { grants }, server, lanServer, relayActive: true });
    try {
      expect(snapshot().lan).toBeUndefined();
      sharing.allowLanAlongsideTailnet = true;
      grants.routeRevision++;
      const active = snapshot();
      expect(active.revision).toBe(2);
      expect(active.lan?.url).toBe('ws://192.168.50.8:4433/kapibala');
      const key = new Uint8Array(32).fill(7);
      const status = projectRemoteStatus({
        server,
        lanServer,
        listenPort: 4433,
        hostName: 'Mac Mini',
        sharing,
        devices: [],
        connections: 0,
        hasRelayToken: true,
        hasActiveRelay: true,
        relayState: 'connected',
        identity: { staticKey: key, staticPublicKey: key, deviceSecretKey: key, deviceKey: 'test' },
        invitation: { code: key, createdAt: 1, expiresAt: 100 },
      });
      const link = status.invitation!.uri;
      expect(link).not.toContain('token=');
      expect(parsePairingRoutes(new URL(link).searchParams)).toEqual({
        lan: active.lan?.url,
        tailscale: sharing.tailnetUrl,
        relay: { url: relay.relayUrl, routeId: relay.relayRouteId },
      });
      network.mockReturnValue([]);
      grants.routeRevision++;
      expect(snapshot().lan).toBeUndefined();
      expect(snapshot()).toMatchObject({
        revision: 3,
        tailscale: { url: sharing.tailnetUrl },
        relay: { routeId: relay.relayRouteId },
      });
    } finally {
      network.mockRestore();
    }
  });
});
