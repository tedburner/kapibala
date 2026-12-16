import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RELAY_FRAME, type RelayFrame } from '@kiturone/kapibala-protocol/relay';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoteHostClient } from '../src/main/remote/client.js';
import { RemoteGrantStore } from '../src/main/remote/grants.js';
import { RemoteHostStore } from '../src/main/remote/hosts.js';
import { loadRemoteIdentity } from '../src/main/remote/identity.js';
import { buildPairingLink, parsePairingLink } from '../src/main/remote/pairing-link.js';
import type { RelaySocketFactory, RelayTransportSocket } from '../src/main/remote/relay-host.js';
import type { RemoteServiceLink } from '../src/main/remote/service-link.js';
import { RemoteAccessService } from '../src/main/remote/service.js';
import type { RemoteHostRequest } from '../src/shared/remote-contracts.js';

class MockTextSocket implements RelayTransportSocket {
  readyState = 0;
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor(
    private readonly onSend: (data: string) => void,
    private readonly onClose: () => void,
  ) {}

  open(): void {
    this.readyState = 1;
    this.emit('open', {});
  }

  receive(data: string): void {
    if (this.readyState !== 1) return;
    this.emit('message', { data });
  }

  send(data: string): void {
    if (this.readyState !== 1) return;
    this.onSend(data);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onClose();
    this.emit('close', { code, reason });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  private emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

/**
 * 进程内最小 Relay 协议路由器：严格校验 `/v1/host/<routeId>` 首帧注册，
 * 访问端 `/v1/connect/<routeId>` 不要求任何令牌，按 `childId` 双向转发密文帧并记录阶段上报。
 */
function createMemoryRelay(expectedHostToken: string) {
  let hostSocket: MockTextSocket | undefined;
  let hostRegistered = false;
  const clients = new Map<string, MockTextSocket>();
  const phases: string[] = [];

  const factory: RelaySocketFactory = (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.startsWith('/v1/host/')) {
      const sock = new MockTextSocket(
        (raw) => {
          const frame = RELAY_FRAME.parse(JSON.parse(raw)) as RelayFrame;
          if (frame.t === 'register') {
            if (frame.token !== expectedHostToken) {
              sock.close(1008, 'BAD_TOKEN');
              return;
            }
            hostRegistered = true;
            sock.receive(JSON.stringify({ t: 'registered', v: 1 }));
            return;
          }
          if (!hostRegistered) {
            sock.close(1008, 'UNREGISTERED');
            return;
          }
          if (frame.t === 'phase') {
            phases.push(frame.phase);
            return;
          }
          if (frame.t === 'data' && frame.d === 'h') {
            clients.get(frame.childId)?.receive(JSON.stringify(frame));
            return;
          }
          if (frame.t === 'close') {
            clients.get(frame.childId)?.receive(JSON.stringify(frame));
            clients.delete(frame.childId);
            return;
          }
          if (frame.t === 'ping') {
            sock.receive(JSON.stringify({ t: 'pong', at: frame.at }));
          }
        },
        () => {
          hostRegistered = false;
          if (hostSocket === sock) hostSocket = undefined;
        },
      );
      hostSocket = sock;
      queueMicrotask(() => sock.open());
      return sock;
    }

    if (parsed.pathname.startsWith('/v1/connect/')) {
      let boundChildId: string | undefined;
      const sock = new MockTextSocket(
        (raw) => {
          const frame = RELAY_FRAME.parse(JSON.parse(raw)) as RelayFrame;
          if (frame.t === 'data' && frame.d === 'c') {
            boundChildId = frame.childId;
            clients.set(frame.childId, sock);
            if (!hostSocket || !hostRegistered) {
              sock.receive(
                JSON.stringify({ t: 'close', childId: frame.childId, reason: 'HOST_GONE' }),
              );
              return;
            }
            hostSocket.receive(JSON.stringify(frame));
            return;
          }
          if (frame.t === 'close' && hostSocket && hostRegistered) {
            hostSocket.receive(JSON.stringify(frame));
          }
        },
        () => {
          if (boundChildId) clients.delete(boundChildId);
        },
      );
      queueMicrotask(() => sock.open());
      return sock;
    }

    throw new Error('UNEXPECTED_URL');
  };

  return { factory, phases };
}

describe('自部署 Relay 客户端与主机集成', () => {
  const dirs: string[] = [];

  function tempHome(): string {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-relay-')));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('密钥只绑定规范化来源，拒绝无效组合且不改写原值', () => {
    const dir = tempHome();
    const store = new RemoteGrantStore(dir);
    const relayUrl = 'wss://a.example.org';
    const token = 'a'.repeat(40);
    store.updateSharing({ relayUrl, relayToken: token });
    const original = store.sharing;
    const grantsPath = path.join(dir, '.kapibala', 'remote', 'grants.json');
    expect(fs.readFileSync(grantsPath, 'utf8')).not.toContain(token);
    expect(() => store.updateSharing({ relayToken: 'b'.repeat(513) })).toThrow('INVALID_REQUEST');
    expect(() =>
      store.updateSharing({ relayUrl: 'wss://b.example.org/path', relayToken: 'other' }),
    ).toThrow('INVALID_RELAY_URL');
    expect(() => store.updateSharing({ relayUrl: 'wss://b.example.org' })).toThrow(
      'RELAY_TOKEN_REQUIRED',
    );
    store.updateSharing({ relayUrl: 'https://A.example.org:443/' });
    expect(store.sharing).toEqual(original);
    expect(new RemoteGrantStore(dir).relayToken()).toBe(token);
    store.updateSharing({ relayUrl: 'wss://b.example.org', relayToken: 'new-value' });
    expect(store.sharing.relayRouteId).not.toBe(original.relayRouteId);
    expect(new RemoteGrantStore(dir).relayToken()).toBe('new-value');
    store.updateSharing({ relayToken: '' });
    expect(new RemoteGrantStore(dir).relayToken()).toBeUndefined();
    store.updateSharing({ relayToken: token });
    store.updateSharing({ relayUrl: '' });
    expect(new RemoteGrantStore(dir).relayToken()).toBeUndefined();
  });

  it('授权文件替换失败时重启仍选中原凭据，旧版无来源密钥不能自动启用', () => {
    const dir = tempHome();
    const store = new RemoteGrantStore(dir);
    store.updateSharing({ relayUrl: 'wss://a.example.org', relayToken: 'original' });
    const file = path.join(dir, '.kapibala', 'remote', 'grants.json');
    fs.renameSync(file, `${file}.bak`);
    fs.mkdirSync(file);
    expect(() => store.updateSharing({ relayToken: 'new-value' })).toThrow(
      'REMOTE_STORAGE_UNAVAILABLE',
    );
    fs.rmdirSync(file);
    fs.renameSync(`${file}.bak`, file);
    expect(new RemoteGrantStore(dir).relayToken()).toBe('original');
    fs.writeFileSync(
      path.join(path.dirname(file), 'relay-secrets.json'),
      JSON.stringify({ version: 1, hostToken: 'legacy' }),
    );
    expect(new RemoteGrantStore(dir).relayToken()).toBeUndefined();
  });

  it('配对链接支持携带自部署 Relay 路由且支持纯 Relay 邀请', () => {
    const key = new Uint8Array(32).fill(7);
    const code = new Uint8Array(32).fill(9);
    const routeId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const relayUrl = 'wss://kapibala-relay.example.workers.dev';

    const hybrid = buildPairingLink({
      host: '192.168.1.10',
      port: 47831,
      relayUrl,
      relayRouteId: routeId,
      code,
      hostStaticKey: key,
      fingerprint: 'ABCD 1234',
      name: 'MacBook',
    });
    const parsedHybrid = parsePairingLink(hybrid);
    expect(parsedHybrid.url).toBe('ws://192.168.1.10:47831/kapibala');
    expect(parsedHybrid.relayUrl).toBe(relayUrl);
    expect(parsedHybrid.relayRouteId).toBe(routeId);

    const relayOnly = buildPairingLink({
      relayUrl,
      relayRouteId: routeId,
      code,
      hostStaticKey: key,
      fingerprint: 'ABCD 1234',
      name: 'MacBook',
    });
    const parsedRelayOnly = parsePairingLink(relayOnly);
    expect(parsedRelayOnly.url).toBe(relayUrl);
    expect(parsedRelayOnly.relayUrl).toBe(relayUrl);
    expect(parsedRelayOnly.relayRouteId).toBe(routeId);
  });

  it('主机经 Relay 注册，零配置访问端完成配对确认与业务调用', async () => {
    const hostHome = tempHome();
    const guestHome = tempHome();
    const hosts = new RemoteHostStore(guestHome);
    const hostToken = 'h'.repeat(48);
    const relay = createMemoryRelay(hostToken);
    const boundTransports: string[] = [];

    const link = {
      generation: { hostInstanceId: 'relay-test', controlEpoch: 1 },
      subscribe: () => () => {},
      async call(request: RemoteHostRequest) {
        if (request.kind === 'bind') {
          boundTransports.push(request.transport);
          return { status: 'authorized', grantGeneration: 1 };
        }
        if (request.kind === 'call' && request.method === 'workspace.list') {
          return { workspaces: [{ id: 'ws-1', name: 'Relay Workspace' }] };
        }
        return {};
      },
    } as unknown as RemoteServiceLink;

    const grants = new RemoteGrantStore(hostHome);
    const service = new RemoteAccessService({
      homeDirectory: hostHome,
      listenPort: 0,
      link,
      grants,
      relaySocketFactory: relay.factory,
      hostName: 'RelayHost',
      workspaces: () => [{ id: 'ws-1', name: 'Relay Workspace' }],
      notify: () => {},
      audit: () => {},
    });
    service.start();

    try {
      const configured = await service.updateSharing({
        relayUrl: 'https://kapibala-relay.example.workers.dev/',
        relayToken: hostToken,
        tailnetUrl: 'wss://host.example.ts.net/kapibala',
        workspaces: ['ws-1'],
        canSend: true,
      });
      expect(configured.sharing.relayUrl).toBe('wss://kapibala-relay.example.workers.dev');
      expect(configured.sharing.relayRouteId).toMatch(/^[a-z0-9]{32}$/);
      expect(configured.sharing.hasRelayToken).toBe(true);

      await service.enable();
      // 等待微任务完成模拟 WebSocket open 与首帧 register。
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(service.status().relayState).toBe('connected');

      const invited = service.issueInvitation();
      expect(invited.invitation?.uri).toContain(
        'relay=wss%3A%2F%2Fkapibala-relay.example.workers.dev',
      );
      const parsed = parsePairingLink(invited.invitation!.uri);
      const guestIdentity = loadRemoteIdentity(guestHome);

      // 访问端不携带任何中继令牌，直接经 Relay 完成 Noise 握手、人工配对确认与业务调用。
      const client = new RemoteHostClient({
        url: parsed.relayUrl!,
        relayUrl: parsed.relayUrl,
        relayRouteId: parsed.relayRouteId,
        relaySocketFactory: relay.factory,
        hostStaticKey: parsed.hostStaticKey,
        deviceSecretKey: guestIdentity.deviceSecretKey,
        deviceName: 'GuestMac',
        invitationCode: parsed.code,
        onPhase: (phase) => {
          if (phase === 'pairing') {
            const pending = service.status().pairing;
            if (pending) service.approvePairing(pending.pairingId);
          }
        },
        onEvent: () => {},
      });

      await client.connect();
      expect(client.state.phase).toBe('connected');
      expect(relay.phases).toEqual(['pairing', 'authorized']);
      expect(boundTransports).toEqual(['relay']);

      const result = (await client.request('workspace.list', {})) as {
        workspaces: Array<{ id: string; name: string }>;
      };
      expect(result.workspaces).toEqual([{ id: 'ws-1', name: 'Relay Workspace' }]);
      client.close();
      const saved = hosts.upsert(parsed);
      await service.disable();
      const reset = await service.updateSharing({ resetRelayRoute: true });
      expect(reset.sharing.relayRouteId).not.toBe(saved.relayRouteId);
      const status = await service.enable();
      const direct = new RemoteHostClient({
        url: `ws://127.0.0.1:${status.port}/kapibala`,
        hostStaticKey: saved.hostStaticKey,
        deviceSecretKey: guestIdentity.deviceSecretKey,
        deviceName: 'GuestMac',
        onPhase: () => {},
        onEvent: () => {
          throw new Error('UNEXPECTED_BUSINESS_EVENT');
        },
        onRelayRoute: (route) =>
          hosts.upsert({
            name: saved.name,
            url: saved.url,
            hostStaticKey: saved.hostStaticKey,
            ...route,
          }),
      });
      try {
        await direct.connect();
        await direct.request('workspace.list', {});
        expect(new RemoteHostStore(guestHome).get(saved.hostId)?.relayRouteId).toBe(
          reset.sharing.relayRouteId,
        );
        expect(boundTransports).toEqual(['relay', 'direct']);
      } finally {
        direct.close();
      }
    } finally {
      await service.stop();
    }
  });
});
