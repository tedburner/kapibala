import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoteHostClient } from '../src/main/remote/client.js';
import { RemoteGrantStore } from '../src/main/remote/grants.js';
import { type RemoteIdentity, loadRemoteIdentity } from '../src/main/remote/identity.js';
import type { RemoteServiceLink, RemoteServiceNotice } from '../src/main/remote/service-link.js';
import { RemoteAccessService } from '../src/main/remote/service.js';

/** 宿主链路的替身：只实现远程服务真正调用的三个成员，并记录转发进来的请求。 */
class FakeLink {
  generation = 1;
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

async function setup() {
  const link = new FakeLink();
  const hostHome = home('host');
  const service = new RemoteAccessService({
    homeDirectory: hostHome,
    listenHost: '127.0.0.1',
    listenPort: 0,
    link: link as unknown as RemoteServiceLink,
    grants: new RemoteGrantStore(hostHome),
    hostName: '测试主机',
    workspaces: () => [{ id: 'w1', name: '测试工作区' }],
    notify: () => {},
    audit: () => {},
  });
  service.start();
  link.attached();
  await service.enable();
  return { service, link };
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
    onEvent: () => {},
  });
  return { client, identity, phases, reasons };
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
  it('邀请配对经人工确认后建立 Noise 连接并转发白名单请求', async () => {
    const { service, link } = await setup();
    try {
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
      client.close();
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
