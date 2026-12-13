import { once } from 'node:events';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoteHostClient } from '../src/main/remote/client.js';
import { RemoteGrantStore } from '../src/main/remote/grants.js';
import { type RemoteIdentity, loadRemoteIdentity } from '../src/main/remote/identity.js';
import type { RemoteServiceLink, RemoteServiceNotice } from '../src/main/remote/service-link.js';
import { RemoteAccessService } from '../src/main/remote/service.js';
import { startWebSocketServer } from '../src/main/remote/websocket.js';

/** 宿主链路的替身：只实现远程服务真正调用的三个成员，并记录转发进来的请求。 */
class FakeLink {
  generation = 1;
  bindDelay = 0;
  failSync = false;
  event(connectionId: string, method: string, params: unknown): void {
    this.listener?.({
      type: 'event',
      generation: { hostInstanceId: 'test-host', controlEpoch: 1 },
      event: { kind: 'event', connectionId, method, params },
    });
  }
  readonly calls: Array<{ kind: string; method?: string; connectionId?: string }> = [];
  private listener?: (notice: RemoteServiceNotice) => void;

  subscribe(listener: (notice: RemoteServiceNotice) => void): () => void {
    this.listener = listener;
    return () => {
      this.listener = undefined;
    };
  }

  async call(request: unknown): Promise<unknown> {
    const call = request as { kind: string; method?: string; connectionId?: string };
    this.calls.push(call);
    if (call.kind === 'grants' && this.failSync) throw new Error('HOST_UNAVAILABLE');
    if (call.method === 'test.invalid') throw new Error('INTERNAL_ERROR');
    if (call.kind === 'bind' && this.bindDelay)
      await new Promise((resolve) => setTimeout(resolve, this.bindDelay));
    if (call.kind === 'bind') return { status: 'authorized' };
    if (call.kind === 'call') return { echoed: call.method };
    return { status: 'ok' };
  }

  attached(): void {
    this.listener?.({
      type: 'attached',
      generation: { hostInstanceId: 'test-host', controlEpoch: 1 },
    });
  }
}

const directories: string[] = [];

function home(name: string): string {
  const root = mkdtempSync(join(tmpdir(), 'kapibala-remote-link-'));
  directories.push(root);
  const target = join(root, name);
  mkdirSync(target, { recursive: true });
  return target;
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function buildService(hostHome = home('host'), listenPort = 0, notify: () => void = () => {}) {
  const link = new FakeLink();
  const grants = new RemoteGrantStore(hostHome);
  // 使用与 Serve 相同的回环监听；测试客户端直接连接本机，不依赖网卡和外部代理。
  grants.updateSharing({ tailnetUrl: 'wss://host.example.ts.net/kapibala' });
  const service = new RemoteAccessService({
    homeDirectory: hostHome,
    listenPort,
    link: link as unknown as RemoteServiceLink,
    grants,
    hostName: '测试主机',
    workspaces: () => [{ id: 'w1', name: '测试工作区' }],
    notify,
    audit: () => {},
  });
  service.start();
  link.attached();
  return { service, link, hostHome };
}
async function setup() {
  const fixture = buildService();
  await fixture.service.enable();
  return fixture;
}

/** 从邀请链接读出主机公钥与一次性凭据；传输层固定走回环，避免测试依赖真实私网地址。 */
function invitationSecrets(uri: string): { hostStaticKey: Uint8Array; code: Uint8Array } {
  const params = new URL(uri).searchParams;
  const key = params.get('key') ?? '';
  const code = params.get('code') ?? '';
  return {
    hostStaticKey: new Uint8Array(Buffer.from(key, 'base64url')),
    code: new Uint8Array(Buffer.from(code, 'base64url')),
  };
}

function hostClient(
  port: number,
  uri: string,
  options: { identity: RemoteIdentity; code?: boolean },
) {
  const secrets = invitationSecrets(uri);
  const { identity } = options;
  const phases: string[] = [];
  const reasons: string[] = [];
  const events: unknown[] = [];
  const client = new RemoteHostClient({
    url: `ws://127.0.0.1:${port}/kapibala`,
    hostStaticKey: secrets.hostStaticKey,
    deviceSecretKey: identity.deviceSecretKey,
    deviceName: '访问端电脑',
    ...(options.code === false ? {} : { invitationCode: secrets.code }),
    onPhase: (phase, reason) => {
      phases.push(phase);
      if (reason) reasons.push(reason);
    },
    onEvent: (method, id, params) => events.push({ method, id, params }),
  });
  return { client, identity, phases, reasons, events };
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('WAIT_TIMEOUT');
}

describe('远程连接往返', () => {
  it.each(['revoke', 'disable', 'reduce'])(
    '落盘失败后断连、清空宿主授权并允许重试 %s',
    async (operation) => {
      const { service, link, hostHome } = await setup();
      const { deviceKey, ...rest } = loadRemoteIdentity(home('guest'));
      const { client } = hostClient(
        service.status().port,
        service.issueInvitation().invitation!.uri,
        { identity: { deviceKey, ...rest } },
      );
      const file = join(hostHome, '.kapibala', 'remote', 'grants.json');
      const backup = `${file}.saved`;
      try {
        const started = client.connect();
        service.approvePairing(
          (await waitFor(() => service.status().pairing ?? undefined)).pairingId,
        );
        await started;
        await client.request('workspace.list', {});
        renameSync(file, backup);
        mkdirSync(file);
        const change = () =>
          operation === 'revoke'
            ? service.revoke(deviceKey)
            : operation === 'disable'
              ? service.disable()
              : service.updateSharing({ workspaces: [] });
        await expect(change()).rejects.toThrow('REMOTE_STORAGE_UNAVAILABLE');
        expect(service.status()).toMatchObject({
          enabled: false,
          connections: 0,
          addresses: [],
          devices: [{ deviceKey }],
        });
        expect(link.calls.filter((c) => c.kind === 'grants').at(-1)).toMatchObject({
          sharingEnabled: false,
          devices: [],
        });
        await waitFor(() => (client.state.phase === 'failed' ? true : undefined));
        rmSync(file, { recursive: true });
        renameSync(backup, file);
        expect(new RemoteGrantStore(hostHome).devices).toHaveLength(1);
        await service.revoke(deviceKey);
        expect(new RemoteGrantStore(hostHome).devices).toHaveLength(0);
      } finally {
        client.close();
        await service.stop();
      }
    },
  );

  it('监听冲突保持关闭，重启保留选择但须明确开启', async () => {
    const { service, hostHome } = await setup();
    const other = buildService(home('other'), service.status().port).service;
    try {
      await expect(other.enable()).rejects.toThrow();
      expect(other.status()).toMatchObject({
        enabled: false,
        addresses: [],
        sharing: { enabled: false },
      });
      await service.updateSharing({ workspaces: ['w1'] });
    } finally {
      await service.stop();
      await other.stop();
    }
    const restarted = buildService(hostHome).service;
    try {
      expect(restarted.status()).toMatchObject({
        enabled: false,
        addresses: [],
        sharing: { workspaces: ['w1'] },
      });
      await restarted.enable();
      expect(restarted.status().addresses).toHaveLength(1);
    } finally {
      await restarted.stop();
    }
  });

  it('邀请配对经人工确认后建立 Noise 连接并转发白名单请求', async () => {
    const { service, link } = await setup();
    try {
      link.bindDelay = 100;
      const status = service.issueInvitation();
      const uri = status.invitation?.uri ?? '';
      expect(uri.startsWith('kapibala://pair?')).toBe(true);
      const identity = loadRemoteIdentity(home('client'));
      const { client } = hostClient(service.status().port, uri, { identity });
      const connecting = client.connect();
      const waiting = await waitFor(() => service.status().pairing ?? undefined);
      expect(waiting.deviceName).toBe('访问端电脑');
      service.approvePairing(waiting.pairingId);
      await connecting;

      expect(client.state.phase).toBe('connected');
      const echo = (await client.request('workspace.list', {})) as { echoed: string };
      expect(echo.echoed).toBe('workspace.list');
      const bind = link.calls.find((call) => call.kind === 'bind');
      expect(bind?.connectionId).toBeTruthy();
      // 主机侧记录的是设备指纹，不是设备名或任何密钥。
      expect(service.status().devices.map((device) => device.deviceKey)).toEqual([
        identity.deviceKey,
      ]);
      await expect(client.request('test.invalid', {})).rejects.toThrow('HOST_UNAVAILABLE');
      await expect(client.request('workspace.list', {})).resolves.toEqual({
        echoed: 'workspace.list',
      });
      client.close();
      await waitFor(() => (service.status().connections === 0 ? true : undefined));
      expect(
        link.calls.some(
          (call) => call.kind === 'unbind' && call.connectionId === bind?.connectionId,
        ),
      ).toBe(true);
    } finally {
      await service.stop();
    }
  });

  it('已配对设备不带邀请码也能重连', async () => {
    const { service } = await setup();
    try {
      const uri = service.issueInvitation().invitation?.uri ?? '';
      const identity = loadRemoteIdentity(home('client'));
      const first = hostClient(service.status().port, uri, { identity });
      const connecting = first.client.connect();
      const waiting = await waitFor(() => service.status().pairing ?? undefined);
      service.approvePairing(waiting.pairingId);
      await connecting;
      first.client.close();

      const second = hostClient(service.status().port, uri, { identity, code: false });
      await second.client.connect();
      expect(second.client.state.phase).toBe('connected');
      second.client.close();
    } finally {
      await service.stop();
    }
  });

  it('两台设备只接收自己的事件，授权同步失败时全部失效', async () => {
    const { service, link } = await setup();
    async function pair(name: string) {
      const uri = service.issueInvitation().invitation!.uri;
      const device = hostClient(service.status().port, uri, {
        identity: loadRemoteIdentity(home(name)),
      });
      const connecting = device.client.connect();
      service.approvePairing(
        (await waitFor(() => service.status().pairing ?? undefined)).pairingId,
      );
      await connecting;
      await device.client.request('workspace.list', {});
      return device;
    }
    try {
      const a = await pair('one');
      const b = await pair('two');
      const id = link.calls.find((call) => call.kind === 'bind')!.connectionId!;
      const subscriptionId = crypto.randomUUID();
      link.event(id, 'workspace.summaryChanged', { workspaceId: 'w1', revision: 1 });
      for (const method of [
        'session.event',
        'approval.requested',
        'approval.closed',
        'run.changed',
      ])
        link.event(id, method, { subscriptionId, seq: 1 });
      await waitFor(() => (a.events.length === 5 ? true : undefined));
      expect(a.events[1]).toMatchObject({ method: 'session.event', id: subscriptionId });
      expect(b.events).toEqual([]);
      expect(service.status().connections).toBe(2);
      link.failSync = true;
      await expect(service.updateSharing({ canApprove: true })).rejects.toThrow('HOST_UNAVAILABLE');
      expect(service.status().connections).toBe(0);
    } finally {
      await service.stop();
    }
  });

  it('错误邀请码被拒绝，且不产生配对记录', async () => {
    const { service } = await setup();
    try {
      const uri = service.issueInvitation().invitation?.uri ?? '';
      const secrets = invitationSecrets(uri);
      const identity = loadRemoteIdentity(home('client'));
      const phases: string[] = [];
      const client = new RemoteHostClient({
        url: `ws://127.0.0.1:${service.status().port}/kapibala`,
        hostStaticKey: secrets.hostStaticKey,
        deviceSecretKey: identity.deviceSecretKey,
        deviceName: '陌生设备',
        invitationCode: new Uint8Array(32).fill(3),
        onPhase: (phase) => phases.push(phase),
        onEvent: () => {},
      });
      await client.connect();
      expect(client.state).toEqual({ phase: 'failed', reason: 'INVITATION_INVALID' });
      expect(phases).toEqual(['connecting', 'failed']);
      expect(service.status().devices).toEqual([]);
      expect(service.status().pairing).toBeNull();
    } finally {
      await service.stop();
    }
  });

  it('撤销设备后连接立即关闭，后续请求被拒绝', async () => {
    const { service } = await setup();
    try {
      const uri = service.issueInvitation().invitation?.uri ?? '';
      const identity = loadRemoteIdentity(home('client'));
      const { client } = hostClient(service.status().port, uri, { identity });
      const connecting = client.connect();
      const waiting = await waitFor(() => service.status().pairing ?? undefined);
      service.approvePairing(waiting.pairingId);
      await connecting;
      await client.request('workspace.list', {});
      await service.revoke(identity.deviceKey);
      await waitFor(() => (client.state.phase === 'failed' ? true : undefined));
      await expect(client.request('workspace.list', {})).rejects.toThrow('SERVICE_INVALIDATED');
    } finally {
      await service.stop();
    }
  });
});

it('关闭共享不等待未升级连接，原端口可再次监听', async () => {
  const { service, link } = await setup();
  const port = service.status().port;
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  try {
    await once(socket, 'connect');
    socket.write('GET /kapibala HTTP/1.1\r\n');
    await new Promise((resolve) => setTimeout(resolve, 30));
    const stopped = service.disable();
    expect(link.calls.at(-1)).toMatchObject({ kind: 'grants', sharingEnabled: false });
    await stopped;
    const other = buildService(home('second'), port);
    try {
      expect((await other.service.enable()).port).toBe(port);
    } finally {
      await other.service.stop();
    }
  } finally {
    socket.destroy();
    await service.stop();
  }
}, 5000);

it('配对通知中同步批准也能结算当前连接', async () => {
  const { service } = buildService(home('instant'), 0, () => {
    const pending = service.status().pairing;
    if (pending) service.approvePairing(pending.pairingId);
  });
  await service.enable();
  const { client } = hostClient(service.status().port, service.issueInvitation().invitation!.uri, {
    identity: loadRemoteIdentity(home('guest')),
  });
  try {
    await client.connect();
    expect(client.state.phase).toBe('connected');
  } finally {
    client.close();
    await service.stop();
  }
});

it('升级请求同包携带首帧时交付一次，半开连接不阻塞关停', async () => {
  const frames: number[][] = [];
  const server = await startWebSocketServer({
    host: '127.0.0.1',
    port: 0,
    path: '/kapibala',
    onConnection: (socket) => socket.onBytes((bytes) => frames.push([...bytes])),
  });
  const socket = connect({ port: server.port, host: '127.0.0.1', allowHalfOpen: true });
  socket.on('error', () => {});
  try {
    await once(socket, 'connect');
    const headers = [
      'GET /kapibala HTTP/1.1',
      'Host: localhost',
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Version: 13',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      '',
      '',
    ];
    socket.write(
      Buffer.concat([Buffer.from(headers.join('\r\n')), Buffer.from([0x82, 0x81, 1, 2, 3, 4, 43])]),
    );
    await waitFor(() => frames[0]);
    await server.close();
    expect(frames).toEqual([[42]]);
  } finally {
    socket.destroy();
    await server.close();
  }
}, 5000);

it('拒绝与断线后仍可重试，重签使旧确认立即失效，批准后消费新邀请', async () => {
  const { service } = await setup();
  const identity = loadRemoteIdentity(home('guest'));
  async function attempt(uri: string) {
    const { client } = hostClient(service.status().port, uri, { identity });
    const done = client.connect();
    const request = await waitFor(() => service.status().pairing ?? undefined);
    return { client, done, id: request.pairingId };
  }
  try {
    const uri = service.issueInvitation().invitation!.uri;
    const denied = await attempt(uri);
    service.denyPairing(denied.id);
    await denied.done;
    expect(denied.client.state.reason).toBe('PAIRING_DENIED');
    const lost = await attempt(uri);
    lost.client.close();
    await lost.done;
    await waitFor(() => !service.status().pairing || undefined);
    const old = await attempt(uri);
    const fresh = service.issueInvitation().invitation!.uri;
    await old.done;
    expect(old.client.state.reason).toBe('INVITATION_INVALID');
    const current = await attempt(fresh);
    expect(() => service.approvePairing(old.id)).toThrow('PAIRING_NOT_FOUND');
    expect(service.status().devices).toHaveLength(0);
    expect(service.approvePairing(current.id).invitation).toBeNull();
    await current.done;
    expect(current.client.state.phase).toBe('connected');
    current.client.close();
  } finally {
    await service.stop();
  }
}, 15_000);
