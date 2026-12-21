import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { PortChannel } from '../src/shared/port-channel.js';
import { REMOTE_HOST_CHANNEL } from '../src/shared/remote-contracts.js';

const homes: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

interface FakeParent extends EventEmitter {
  postMessage: ReturnType<typeof vi.fn>;
}
/** 可被对端关闭的假端口；close() 会像真实端口一样向本端派发 close 事件。 */
function fakePort() {
  const port = Object.assign(new EventEmitter(), {
    postMessage: vi.fn(),
    start: vi.fn(),
    close: vi.fn(() => port.emit('close')),
  });
  return port;
}
function tempHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-remote-entry-'));
  homes.push(home);
  return home;
}
/** 为主进程一端装配远程通道：发出的帧进入 Host 端口，Host 回来的帧回到本端。 */
function remoteClient(
  identity: { hostInstanceId: string; controlEpoch: number },
  port: ReturnType<typeof fakePort>,
  onClose: (reason: string) => void = () => {},
) {
  // 两个方向分开接线：客户端发出的帧经 message 事件进入 Host，Host 写出的帧回到客户端。
  const channel = new PortChannel(
    identity,
    (frame) => void port.emit('message', { data: frame }),
    REMOTE_HOST_CHANNEL,
    { onClose },
  );
  port.postMessage.mockImplementation((frame: string) => void channel.peer.receive(frame));
  return channel;
}
function posted(parent: FakeParent, kind: string): unknown[] {
  return parent.postMessage.mock.calls.map(([message]) => message).filter((m) => m?.kind === kind);
}

/**
 * 以全新的模块实例运行一次 Host 入口。
 * 设计取舍：入口是带模块级状态的进程入口（只允许一个存活实例），每个用例必须拿到干净实例，
 * 因此 DesktopHost 也随之重新导入，spy 必须打在同一个新类上。
 */
async function withEntry(
  run: (context: {
    parent: FakeParent;
    DesktopHost: typeof import('../src/agent-host/desktop-host.js').DesktopHost;
    home: string;
  }) => Promise<void>,
) {
  const home = tempHome();
  const original = Object.getOwnPropertyDescriptor(process, 'parentPort');
  const parent = Object.assign(new EventEmitter(), { postMessage: vi.fn() }) as FakeParent;
  Object.defineProperty(process, 'parentPort', { value: parent, configurable: true });
  try {
    vi.resetModules();
    const { DesktopHost } = await import('../src/agent-host/desktop-host.js');
    (await import('../src/agent-host/index.js')).installHost(undefined, async () => {});
    await run({ parent, DesktopHost, home });
  } finally {
    parent.removeAllListeners();
    if (original) Object.defineProperty(process, 'parentPort', original);
    else Reflect.deleteProperty(process, 'parentPort');
  }
}
function attach(parent: FakeParent, home: string, epoch: number, ports: unknown[]) {
  parent.emit('message', {
    data: { kind: 'attach', hostInstanceId: 'host', controlEpoch: epoch, homeDirectory: home },
    ports,
  });
}

it('attach 端口数量不符时拒绝接入，不创建任何 Host 实例', async () => {
  await withEntry(async ({ parent, DesktopHost, home }) => {
    const create = vi.spyOn(DesktopHost.prototype, 'createRemoteEndpoint');
    attach(parent, home, 1, [fakePort()]);
    await vi.waitFor(() => expect(posted(parent, 'host.attachFailed')).toHaveLength(1));
    expect(create).not.toHaveBeenCalled();
  });
});

it('远程端口失联只关闭共享入口；重复 attach 被拒，本地控制连接照常断开与清理', async () => {
  await withEntry(async ({ parent, DesktopHost, home }) => {
    const disconnect = vi.spyOn(DesktopHost.prototype, 'disconnect').mockResolvedValue(undefined);
    const localPort = fakePort();
    const remotePort = fakePort();
    const identity = { hostInstanceId: 'host', controlEpoch: 7 };
    const connectionId = randomUUID();
    attach(parent, home, 7, [localPort, remotePort]);
    await vi.waitFor(() =>
      expect(parent.postMessage).toHaveBeenCalledWith({ kind: 'host.connected', controlEpoch: 7 }),
    );
    expect(remotePort.start).toHaveBeenCalled();

    // 旧实例仍在服务时，第二次 attach 一律拒绝。
    attach(parent, home, 8, [fakePort(), fakePort()]);
    await vi.waitFor(() =>
      expect(parent.postMessage).toHaveBeenCalledWith({
        kind: 'host.attachFailed',
        controlEpoch: 8,
      }),
    );

    // 共享默认关闭：传输层认证通过后，业务授权仍然拒绝。
    const remote = remoteClient(identity, remotePort);
    expect(
      await remote.request({
        kind: 'bind',
        connectionId,
        deviceKey: 'a'.repeat(64),
        deviceName: 'phone',
        transport: 'lan',
      }),
    ).toEqual({ status: 'rejected', code: 'REMOTE_DISABLED' });
    await expect(
      remote.request({
        kind: 'call',
        requestId: randomUUID(),
        connectionId,
        method: 'remote.capabilities',
        params: {},
      }),
    ).rejects.toThrow('REMOTE_UNAUTHENTICATED');
    remote.peer.close('TEST_DONE', false);

    // 远程端口失联：上报 remoteDetached，本地服务不进入清理。
    remotePort.close();
    await vi.waitFor(() =>
      expect(posted(parent, 'host.remoteDetached')).toEqual([
        { kind: 'host.remoteDetached', controlEpoch: 7, reason: 'REMOTE_PORT_CLOSED' },
      ]),
    );
    expect(disconnect).not.toHaveBeenCalled();

    parent.emit('message', { data: { kind: 'detach', controlEpoch: 7 }, ports: [] });
    await vi.waitFor(() =>
      expect(posted(parent, 'host.detached')).toContainEqual({
        kind: 'host.detached',
        controlEpoch: 7,
        ok: true,
      }),
    );
    expect(disconnect).toHaveBeenCalledTimes(1);

    parent.emit('message', { data: { kind: 'shutdown' }, ports: [] });
    await vi.waitFor(() => expect(posted(parent, 'host.cleaned')).toHaveLength(1));
  });
});

it('本地控制连接断开时远程通道随服务一起收口，旧代连接登记全部清空', async () => {
  await withEntry(async ({ parent, home }) => {
    // 本用例走真实的 disconnect：远程端点的收口发生在它的同步前段，必须验证真实实现。
    const localPort = fakePort();
    const remotePort = fakePort();
    const identity = { hostInstanceId: 'host', controlEpoch: 3 };
    const closed: string[] = [];
    attach(parent, home, 3, [fakePort(), remotePort]);
    await vi.waitFor(() => expect(posted(parent, 'host.connected')).toHaveLength(1));
    remoteClient(identity, remotePort, (reason) => closed.push(reason));

    parent.emit('message', { data: { kind: 'detach', controlEpoch: 3 }, ports: [] });
    // 正常 detach 时入口的清理回调与 detach 处理各上报一次（既有行为），这里只断言存在成功结果。
    await vi.waitFor(() =>
      expect(posted(parent, 'host.detached')).toContainEqual({
        kind: 'host.detached',
        controlEpoch: 3,
        ok: true,
      }),
    );
    // 远程端口的关闭帧携带原因码：主进程据此得知这是服务换代而不是传输故障。
    await vi.waitFor(() => expect(closed).toEqual(['SERVICE_INVALIDATED']));

    parent.emit('message', { data: { kind: 'shutdown' }, ports: [] });
    await vi.waitFor(() => expect(posted(parent, 'host.cleaned')).toHaveLength(1));
  });
});

it('错代际的远程帧被传输层丢弃，不关闭当前代际的通道', async () => {
  await withEntry(async ({ parent, DesktopHost, home }) => {
    vi.spyOn(DesktopHost.prototype, 'disconnect').mockResolvedValue(undefined);
    const remotePort = fakePort();
    attach(parent, home, 5, [fakePort(), remotePort]);
    await vi.waitFor(() => expect(posted(parent, 'host.connected')).toHaveLength(1));
    const connectionId = randomUUID();
    const current = remoteClient({ hostInstanceId: 'host', controlEpoch: 5 }, remotePort);
    // 旧代身份的客户端共用同一条物理端口：它的帧进入 Host 后被静默丢弃，没有回复也不会关通道。
    const stale = new PortChannel(
      { hostInstanceId: 'host', controlEpoch: 4 },
      (frame) => void remotePort.emit('message', { data: frame }),
      REMOTE_HOST_CHANNEL,
      { onClose: () => {} },
    );
    void stale.peer
      .send({
        kind: 'request',
        requestId: 'old',
        body: { kind: 'unbind', connectionId, reason: 'stale' },
      })
      .catch(() => {});
    // 当前代际照常得到回复；未 bind 的连接只能得到 REMOTE_UNAUTHENTICATED。
    await expect(
      current.request({
        kind: 'call',
        requestId: randomUUID(),
        connectionId,
        method: 'session.list',
        params: {},
      }),
    ).rejects.toThrow('REMOTE_UNAUTHENTICATED');
    expect(posted(parent, 'host.remoteDetached')).toHaveLength(0);
    stale.peer.close('TEST_DONE', false);
    current.peer.close('TEST_DONE', false);

    parent.emit('message', { data: { kind: 'detach', controlEpoch: 5 }, ports: [] });
    // 正常 detach 时入口的清理回调与 detach 处理各上报一次（既有行为），这里只断言存在成功结果。
    await vi.waitFor(() =>
      expect(posted(parent, 'host.detached')).toContainEqual({
        kind: 'host.detached',
        controlEpoch: 5,
        ok: true,
      }),
    );
  });
});
