import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import type { RemoteHostClientOptions } from '../src/main/remote/client.js';
import { RemoteWindowManager, type RemoteWindowManagerDeps } from '../src/main/remote/windows.js';

const clients: RemoteHostClientOptions[] = [];
const request = vi.fn();
const post = vi.fn();
let port: EventEmitter;

vi.mock('electron', () => ({
  MessageChannelMain: class {
    port1 = Object.assign(new EventEmitter(), {
      start() {},
      close() {},
      postMessage: post,
    });
    port2 = {};
    constructor() {
      port = this.port1;
    }
  },
}));

vi.mock('../src/main/remote/client.js', () => ({
  RemoteHostClient: class {
    constructor(options: RemoteHostClientOptions) {
      clients.push(options);
    }
    transport = clients.length ? 'relay' : 'lan';
    request = request;
    async connect() {}
    close() {}
  },
}));

/** 只替换网络与 Electron 端口，按实际回调时序验证后台重试和视图解绑。 */
function manager() {
  const host = { hostId: 'saved', name: 'desktop', hostStaticKey: new Uint8Array(32) };
  return new RemoteWindowManager({
    hosts: { get: () => host, list: () => [host], touch() {} },
    identity: () => ({}),
    locale: () => 'zh-CN',
    notifyMain() {},
  } as unknown as RemoteWindowManagerDeps);
}

afterEach(() => {
  vi.useRealTimers();
  clients.length = 0;
  request.mockReset();
  post.mockReset();
});

it('临时断线后重连，已配对设备遭拒后停止后台重试', () => {
  vi.useFakeTimers();
  const windows = manager();
  windows.startAutoConnect();
  clients[0]!.onPhase('failed', 'TRANSPORT_CLOSED');
  vi.advanceTimersByTime(10_000);
  expect(clients).toHaveLength(2);
  clients[1]!.onPhase('failed', 'INVITATION_INVALID');
  vi.advanceTimersByTime(120_000);
  expect(clients).toHaveLength(2);
  expect(windows.summaries()[0]?.reason).toBe('INVITATION_INVALID');
  windows.closeAll();
});

it('重连广播更新线路，切回本机后迟到的附着结果按原订阅号释放', async () => {
  const windows = manager();
  windows.attachMain({ id: 1, postMessage() {} } as unknown as WebContents, 'saved');
  clients[0]!.onPhase('connected');
  expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ transport: 'lan' }));
  windows.reconnect('saved');
  clients[1]!.onPhase('connected');
  expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ transport: 'relay' }));

  let resolve!: (value: unknown) => void;
  request.mockResolvedValue({}).mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  port.emit('message', { data: { kind: 'call', id: '1', method: 'session.attach', params: {} } });
  windows.detachMain(1);
  resolve({ subscriptionId: 'late' });
  await Promise.resolve();
  expect(request).toHaveBeenLastCalledWith('session.detach', { subscriptionId: 'late' });
  expect(post).toHaveBeenCalledTimes(2);
  windows.closeAll();
});

it('外部代理打开与附着会登记订阅并转发实时快照，切离后迟到结果同样释放', async () => {
  const windows = manager();
  windows.attachMain({ id: 2, postMessage() {} } as unknown as WebContents, 'saved');
  clients[0]!.onPhase('connected');

  request.mockResolvedValueOnce({ subscriptionId: 'ext-sub-1', session: { id: 's1' } });
  port.emit('message', {
    data: { kind: 'call', id: 'open-1', method: 'external.open', params: {} },
  });
  await Promise.resolve();
  await Promise.resolve();

  const liveSnap = { subscriptionId: 'ext-sub-1', session: { id: 's1', status: 'running' } };
  clients[0]!.onEvent('external.snapshotChanged', 'ext-sub-1', liveSnap);
  expect(post).toHaveBeenLastCalledWith({
    kind: 'event',
    method: 'external.snapshotChanged',
    subscriptionId: 'ext-sub-1',
    params: liveSnap,
  });

  request.mockResolvedValueOnce({ subscriptionId: 'ext-sub-2', session: { id: 's2' } });
  port.emit('message', {
    data: { kind: 'call', id: 'attach-2', method: 'external.attach', params: {} },
  });
  await Promise.resolve();
  await Promise.resolve();

  const beforeStale = post.mock.calls.length;
  clients[0]!.onEvent('external.snapshotChanged', 'ext-sub-1', liveSnap);
  expect(post).toHaveBeenCalledTimes(beforeStale);

  const nextSnap = { subscriptionId: 'ext-sub-2', session: { id: 's2', status: 'running' } };
  clients[0]!.onEvent('external.snapshotChanged', 'ext-sub-2', nextSnap);
  expect(post).toHaveBeenLastCalledWith({
    kind: 'event',
    method: 'external.snapshotChanged',
    subscriptionId: 'ext-sub-2',
    params: nextSnap,
  });

  let resolveLate!: (value: unknown) => void;
  request.mockResolvedValue({}).mockReturnValueOnce(
    new Promise((done) => {
      resolveLate = done;
    }),
  );
  port.emit('message', {
    data: { kind: 'call', id: 'open-late', method: 'external.open', params: {} },
  });
  windows.detachMain(2);
  resolveLate({ subscriptionId: 'ext-late' });
  await Promise.resolve();
  expect(request).toHaveBeenLastCalledWith('session.detach', { subscriptionId: 'ext-late' });
  windows.closeAll();
});
