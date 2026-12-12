import { randomUUID } from 'node:crypto';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';
import { RemoteHostEndpoint, RemoteMethodTable } from '../src/agent-host/remote/host-endpoint.js';
import {
  type RemotePortLike,
  RemoteServiceLink,
  type RemoteServiceNotice,
} from '../src/main/remote/service-link.js';
import type { RemoteBindResult } from '../src/shared/remote-contracts.js';

const channels: MessageChannel[] = [];
afterEach(() => {
  for (const channel of channels.splice(0)) {
    channel.port1.close();
    channel.port2.close();
  }
  vi.restoreAllMocks();
});

/** 用真实的 Node MessageChannel 连接主进程链路与 Host 端点，验证两端的完整信封交互。 */
function pair() {
  const channel = new MessageChannel();
  channels.push(channel);
  return channel;
}
function mainPort(port: MessagePort): RemotePortLike {
  const like = {
    postMessage: (value: unknown) => port.postMessage(value),
    on: (event: 'message' | 'close', listener: (arg?: unknown) => void) =>
      event === 'message'
        ? port.on('message', (data) => listener({ data }))
        : port.on('close', () => listener()),
    start: () => port.start(),
    close: () => port.close(),
  };
  return like as RemotePortLike;
}
function hostTransport(port: MessagePort) {
  return {
    post: (frame: string) => port.postMessage(frame),
    listen: (receive: (raw: unknown) => void) => {
      port.on('message', (data) => receive(data));
      port.start();
    },
    close: () => port.close(),
  };
}
function harness(
  authorizer: () => Promise<RemoteBindResult> = async () => ({
    status: 'authorized',
    grantGeneration: 1,
  }),
) {
  const { port1, port2 } = pair();
  const notices: RemoteServiceNotice[] = [];
  const records: { event: string; fields: Record<string, unknown> }[] = [];
  const link = new RemoteServiceLink((entry) =>
    records.push({ event: entry.event, fields: entry.fields ?? {} }),
  );
  link.subscribe((notice) => notices.push(notice));
  const hostClosed: string[] = [];
  const endpoint = new RemoteHostEndpoint(
    { hostInstanceId: 'host', controlEpoch: 1 },
    new RemoteMethodTable(),
    { authorize: authorizer },
    undefined,
    { onClosed: (reason) => hostClosed.push(reason), onGrants: () => {}, onUnbound: () => {} },
  );
  endpoint.attach(hostTransport(port2));
  return { link, endpoint, notices, records, hostClosed, port: mainPort(port1) };
}
const bind = (connectionId: string) => ({
  kind: 'bind' as const,
  connectionId,
  deviceKey: 'b'.repeat(64),
  deviceName: 'desktop-b',
  transport: 'relay' as const,
});
const call = (connectionId: string, method: string) => ({
  kind: 'call' as const,
  requestId: randomUUID(),
  connectionId,
  method,
  params: {},
});

it('链路未就绪时拒绝调用；附着后 bind、能力查询与白名单外调用各自得到确定结果', async () => {
  const { link, notices, port } = harness();
  const connectionId = randomUUID();
  await expect(link.call(bind(connectionId))).rejects.toThrow('HOST_UNAVAILABLE');
  expect(link.generation).toBeUndefined();

  link.attach({ hostInstanceId: 'host', controlEpoch: 1 }, port);
  expect(link.generation).toEqual({ hostInstanceId: 'host', controlEpoch: 1 });
  await vi.waitFor(() =>
    expect(notices).toEqual([
      { type: 'attached', generation: { hostInstanceId: 'host', controlEpoch: 1 } },
    ]),
  );

  expect(await link.call(bind(connectionId))).toEqual({ status: 'authorized', grantGeneration: 1 });
  expect(await link.call(call(connectionId, 'remote.capabilities'))).toEqual({
    hostInstanceId: 'host',
    controlEpoch: 1,
    methods: [],
  });
  await expect(link.call(call(connectionId, 'session.list'))).rejects.toThrow('FORBIDDEN');
  await expect(link.call(call(randomUUID(), 'remote.capabilities'))).rejects.toThrow(
    'REMOTE_UNAUTHENTICATED',
  );
});

it('授权被拒的连接不进入登记；配对中的连接同样不能调用业务面', async () => {
  const { link, port, endpoint } = harness(async () => ({
    status: 'pairing',
    pairingId: randomUUID(),
  }));
  const pairing = randomUUID();
  link.attach({ hostInstanceId: 'host', controlEpoch: 1 }, port);
  const result = (await link.call(bind(pairing))) as RemoteBindResult;
  expect(result.status).toBe('pairing');
  expect(endpoint.connection(pairing)).toBeUndefined();
  await expect(link.call(call(pairing, 'remote.capabilities'))).rejects.toThrow(
    'REMOTE_UNAUTHENTICATED',
  );

  const rejected = randomUUID();
  await expect(
    link.call({ kind: 'unbind', connectionId: rejected, reason: 'not-bound' }),
  ).resolves.toEqual({});
});

it('主进程使链路失效时通知订阅方，Host 端点收到同一个原因并清空连接', async () => {
  const { link, endpoint, notices, hostClosed, port, records } = harness();
  const connectionId = randomUUID();
  link.attach({ hostInstanceId: 'host', controlEpoch: 1 }, port);
  await link.call(bind(connectionId));
  expect(endpoint.connection(connectionId)).toBeDefined();

  link.invalidate('SERVICE_INVALIDATED');
  link.invalidate('SERVICE_INVALIDATED');
  await vi.waitFor(() => expect(hostClosed).toEqual(['SERVICE_INVALIDATED']));
  expect(endpoint.connection(connectionId)).toBeUndefined();
  expect(notices.at(-1)).toEqual({
    type: 'invalidated',
    generation: { hostInstanceId: 'host', controlEpoch: 1 },
    reason: 'SERVICE_INVALIDATED',
  });
  expect(link.generation).toBeUndefined();
  await expect(link.call(call(connectionId, 'remote.capabilities'))).rejects.toThrow(
    'HOST_UNAVAILABLE',
  );
  expect(records.map((item) => item.event)).toEqual([
    'main.remote_service_attached',
    'main.remote_service_invalidated',
  ]);
  expect(JSON.stringify(records)).not.toContain('"host"');
});

it('Host 主动关闭时，链路以关闭帧携带的原因上报而不是传输层的 PEER_CLOSED', async () => {
  const { link, notices, port } = harness();
  link.attach({ hostInstanceId: 'host', controlEpoch: 1 }, port);
  await vi.waitFor(() => expect(notices).toHaveLength(1));
  const { port1, port2 } = pair();
  const endpoint = new RemoteHostEndpoint(
    { hostInstanceId: 'host', controlEpoch: 2 },
    new RemoteMethodTable(),
    { authorize: async () => ({ status: 'rejected', code: 'REMOTE_DISABLED' }) },
    undefined,
    { onClosed: () => {}, onGrants: () => {}, onUnbound: () => {} },
  );
  endpoint.attach(hostTransport(port2));
  link.attach({ hostInstanceId: 'host', controlEpoch: 2 }, mainPort(port1));
  endpoint.detach('SERVICE_INVALIDATED');
  // 第一代链路已因换代产生过一次 SUPERSEDED 失效，这里只等第二代的原因码。
  await vi.waitFor(() =>
    expect(
      notices.filter(
        (notice) => notice.type === 'invalidated' && notice.generation.controlEpoch === 2,
      ),
    ).toHaveLength(1),
  );
  expect(notices.some((notice) => notice.type === 'event')).toBe(false);
  expect(notices.at(-1)).toMatchObject({ type: 'invalidated', reason: 'SERVICE_INVALIDATED' });
});

it('渲染器重载换代：新一代链路接管后，旧端口的迟到关闭不影响新一代', async () => {
  const { link, notices, port: stalePort } = harness();
  link.attach({ hostInstanceId: 'host', controlEpoch: 1 }, stalePort);
  const { port1, port2 } = pair();
  const second = new RemoteHostEndpoint(
    { hostInstanceId: 'host', controlEpoch: 2 },
    new RemoteMethodTable(),
    { authorize: async () => ({ status: 'authorized', grantGeneration: 1 }) },
    undefined,
    { onClosed: () => {}, onGrants: () => {}, onUnbound: () => {} },
  );
  second.attach(hostTransport(port2));
  // 新一代附着时先让旧代以 SUPERSEDED 失效，旧代连接不会跨越到新一代。
  link.attach({ hostInstanceId: 'host', controlEpoch: 2 }, mainPort(port1));
  await vi.waitFor(() =>
    expect(notices.filter((notice) => notice.type === 'invalidated')).toEqual([
      {
        type: 'invalidated',
        generation: { hostInstanceId: 'host', controlEpoch: 1 },
        reason: 'SUPERSEDED',
      },
    ]),
  );
  // 旧端口此刻才真正关闭：不得再产生失效通知，也不得清掉新一代。
  stalePort.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(notices.filter((notice) => notice.type === 'invalidated')).toHaveLength(1);
  expect(link.generation).toEqual({ hostInstanceId: 'host', controlEpoch: 2 });
  const connectionId = randomUUID();
  expect(await link.call(bind(connectionId))).toEqual({ status: 'authorized', grantGeneration: 1 });
  expect(second.connection(connectionId)).toBeDefined();
});
