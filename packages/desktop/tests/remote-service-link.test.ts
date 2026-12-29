import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import type { ManagedHostSession } from '@kiturone/kapibala-host/host';
import { type PresentationEvent, createPresentation } from '@kiturone/kapibala-host/view-model';
import type { RemoteApproval, RemoteSnapshot } from '@kiturone/kapibala-protocol/remote';
import { afterEach, expect, it, vi } from 'vitest';
import { DesktopHost } from '../src/agent-host/desktop-host.js';
import { RemoteHostEndpoint, RemoteMethodTable } from '../src/agent-host/remote/host-endpoint.js';
import { TimelineAuditLogger } from '../src/daemon/timeline/audit.js';
import { TimelineSubscriptionHub } from '../src/daemon/timeline/hub.js';
import { TimelineSource } from '../src/daemon/timeline/source.js';
import { TimelineStore } from '../src/daemon/timeline/store.js';
import { RemoteGrantStore } from '../src/main/remote/grants.js';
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
    version: 2,
    features: [],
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

it('本机持锁时两端可附着，运行、审批与回执按设备隔离，撤权后旧连接不可用', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-remote-business-'));
  const events: RemoteServiceNotice[] = [];
  const notify = vi.fn(async () => {});
  const listeners = new Set<(event: PresentationEvent) => void>();
  const host = new DesktopHost(home, notify, async (options) => {
    const identity = { conversationId: options.conversationId!, branchId: 'main', viewEpoch: 1 };
    const state = createPresentation(identity);
    return {
      conversationId: identity.conversationId,
      worktree: () => undefined,
      configuration: () => ({}),
      isBusy: () => false,
      snapshot: () => state,
      subscribeEvents: (cb: (event: PresentationEvent) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      subscribeInspection: () => () => {},
      subscribeWatches: () => () => {},
      watches: () => [],
      cancel: async () => {},
      dispose: async () => {},
      run: async () => {
        for (const cb of listeners)
          cb({
            ...identity,
            sequence: 1,
            change: {
              type: 'append',
              messageId: 'msg',
              blockId: 'blk',
              kind: 'text',
              text: 'reply /tmp/hidden.txt',
            },
          });
        await options.approvalChannel!.requestApproval({
          toolName: 'write_file',
          input: { path: 'proof.txt' },
          capabilities: [],
          rootDir: options.workspaceRoot!,
          sessionAllowed: false,
        });
      },
    } as unknown as ManagedHostSession;
  });
  const link = new RemoteServiceLink(() => {});
  const { port1, port2 } = pair();
  const identity = { hostInstanceId: randomUUID(), controlEpoch: 1 };
  const endpoint = host.createRemoteEndpoint(identity, {
    onGrants: () => {},
    onUnbound: () => {},
    onClosed: () => {},
  });
  endpoint.attach(hostTransport(port2));
  link.subscribe((event) => events.push(event));
  link.attach(identity, mainPort(port1));
  const workspace = host.workspaces.openDefault();
  const workspaceId = workspace.id;
  host.workspaces.confirm(workspaceId, workspace.trustToken, true);
  const manager = host.workspaces.manager(workspaceId);
  const session = await manager.create();
  const conversationId = session.conversationId;
  const grant = new RemoteGrantStore(home);
  grant.updateSharing({
    enabled: true,
    workspaces: [workspaceId],
    canSend: true,
    canApprove: true,
  });
  const a = randomUUID();
  const b = randomUUID();
  const request = (id: string, method: string, params: unknown) =>
    link.call({ ...call(id, method), params });
  const attach = (id: string) =>
    request(id, 'session.attach', { workspaceId, conversationId }) as Promise<RemoteSnapshot>;
  try {
    await session.store.append({
      role: 'user',
      timestamp: Date.now(),
      content: [{ type: 'text', text: 'hello' }],
    });
    const local = await host.dispatch('session.open', { workspaceId, conversationId });
    for (const c of ['a', 'b'])
      grant.pairDevice({ deviceKey: c.repeat(64), deviceName: c, workspaces: [workspaceId] });
    await link.call(grant.snapshot());
    await link.call({ ...bind(a), deviceKey: 'a'.repeat(64) });
    await link.call(bind(b));
    await expect(request(a, 'message.send', {})).rejects.toThrow('INVALID_REQUEST');
    const first = await attach(a);
    const second = await attach(b);
    const remoteScope = { subscriptionId: first.subscriptionId };
    expect(await request(a, 'remote.capabilities', {})).toMatchObject({
      features: expect.arrayContaining(['swarm_read']),
    });
    expect(await request(a, 'swarm.status', remoteScope)).toEqual({ run: null });
    await expect(request(b, 'swarm.status', remoteScope)).rejects.toThrow();
    await expect(request(a, 'swarm.status', { ...remoteScope, action: 'start' })).rejects.toThrow();
    const operationId = randomUUID();
    const body = { subscriptionId: first.subscriptionId, operationId, text: 'hello' };
    const accepted = await request(a, 'message.send', body);
    await expect(request(a, 'message.send', body)).resolves.toEqual(accepted);
    await expect(request(a, 'message.send', { ...body, text: 'changed' })).rejects.toThrow(
      'OPERATION_CONFLICT',
    );
    await expect(
      request(b, 'operation.get', { operationId, subscriptionId: second.subscriptionId }),
    ).resolves.toEqual({ status: 'unknown' });
    await expect(
      request(b, 'session.detach', { subscriptionId: first.subscriptionId }),
    ).rejects.toThrow('SUBSCRIPTION_UNKNOWN');
    const eventFor = (method: string) =>
      events.flatMap((n) =>
        n.type === 'event' && n.event.method === method && n.event.connectionId === a
          ? [n.event.params]
          : [],
      );
    await vi.waitFor(() => expect(eventFor('approval.requested')).toHaveLength(1));
    expect(eventFor('session.event')).toHaveLength(1);
    expect(JSON.stringify(eventFor('session.event'))).not.toContain('hidden.txt');
    const { approval } = eventFor('approval.requested')[0] as { approval: RemoteApproval };
    const again = await attach(a);
    const subscriptionId = again.subscriptionId;
    expect(again.approvals[0]?.approvalId).toBe(approval.approvalId);
    await expect(
      request(a, 'operation.get', { operationId, subscriptionId }),
    ).resolves.toMatchObject({ status: 'accepted' });
    await request(a, 'approval.reply', {
      subscriptionId,
      approvalId: approval.approvalId,
      runId: approval.runId,
      choice: 'deny_once',
    });
    await vi.waitFor(() =>
      expect(eventFor('run.changed').at(-1)).toMatchObject({ receipt: { phase: 'idle' } }),
    );
    expect(eventFor('approval.closed')).toHaveLength(1);
    // 回收先于下一次发送通知两端。访问端重取落盘快照后，首次续发即可创建新的槽位。
    const opened = local as { sessionId: string };
    await host.dispatch('session.close', { workspaceId, sessionId: opened.sessionId });
    await vi.waitFor(() => expect(eventFor('session.invalidated')).toHaveLength(1));
    expect(listeners.size).toBe(0);
    const fresh = await attach(a);
    await expect(
      request(a, 'operation.get', { operationId, subscriptionId: fresh.subscriptionId }),
    ).resolves.toMatchObject({ status: 'accepted' });
    const next = (await request(a, 'message.send', {
      subscriptionId: fresh.subscriptionId,
      operationId: randomUUID(),
      text: 'next',
    })) as { sessionId: string };
    expect(next.sessionId).not.toEqual(opened.sessionId);
    const reopened = await host.dispatch('session.open', { workspaceId, conversationId });
    expect(reopened).toMatchObject({ sessionId: next.sessionId });
    grant.updateSharing({ workspaces: [] });
    await link.call(grant.snapshot());
    expect(endpoint.connectionCount).toBe(0);
    expect(listeners.size).toBe(0);
    await expect(request(a, 'operation.get', { operationId, subscriptionId })).rejects.toThrow(
      'REMOTE_UNAUTHENTICATED',
    );
    await expect(host.dispatch('session.open', { workspaceId, conversationId })).resolves.toEqual(
      reopened,
    );
  } finally {
    link.invalidate('TEST_DONE');
    await host.disconnect();
    await session.release();
    await manager.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('路由修订在主机重启、系统时间回拨后仍单调递增', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-route-revision-'));
  try {
    const first = new RemoteGrantStore(home);
    first.advanceRoutes();
    const next = new RemoteGrantStore(home);
    expect(next.routeRevision).toBe(first.routeRevision);
    vi.spyOn(Date, 'now').mockReturnValue(1);
    next.advanceRoutes();
    expect(next.routeRevision).toBe(first.routeRevision + 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('同一原生会话的真实历史在本地与授权端水位一致，远程补页不返回本机路径', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-timeline-business-'));
  fs.mkdirSync(path.join(home, '.kapibala'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.kapibala', 'settings.json'),
    JSON.stringify({
      defaultModel: 'offline',
      profiles: [
        {
          id: 'offline',
          name: 'offline',
          provider: 'openai-compatible',
          modelName: 'offline',
          baseURL: 'http://127.0.0.1:1/v1',
          apiKeyEnv: 'NONE',
          apiKey: 'dummy-key',
        },
      ],
    }),
  );
  const store = new TimelineStore({ persistDir: path.join(home, 'timeline') });
  const hub = new TimelineSubscriptionHub(store);
  const source = new TimelineSource(store, hub, new TimelineAuditLogger());
  const host = new DesktopHost(home, async () => {}, undefined, undefined, source);
  const link = new RemoteServiceLink(() => {});
  const { port1, port2 } = pair();
  const identity = { hostInstanceId: randomUUID(), controlEpoch: 1 };
  const endpoint = host.createRemoteEndpoint(identity, {
    onGrants: () => {},
    onUnbound: () => {},
    onClosed: () => {},
  });
  endpoint.attach(hostTransport(port2));
  link.attach(identity, mainPort(port1));
  const workspace = host.workspaces.openDefault();
  const workspaceId = workspace.id;
  host.workspaces.confirm(workspaceId, workspace.trustToken, true);
  const manager = host.workspaces.manager(workspaceId);
  const session = await manager.create();
  const conversationId = session.conversationId;
  try {
    await session.store.append({
      role: 'user',
      timestamp: Date.now(),
      content: [{ type: 'text', text: 'timeline-proof /tmp/private.txt' }],
    });
    await session.release();
    const opened = (await host.dispatch('session.open', { workspaceId, conversationId })) as {
      sessionId: string;
    };
    const grants = new RemoteGrantStore(home);
    grants.updateSharing({ enabled: true, workspaces: [workspaceId] });
    const id = randomUUID();
    grants.pairDevice({
      deviceKey: bind(id).deviceKey,
      deviceName: 'test',
      workspaces: [workspaceId],
    });
    await link.call(grants.snapshot());
    await link.call(bind(id));
    const request = (method: string, params: unknown) => link.call({ ...call(id, method), params });
    const attached = (await request('session.attach', {
      workspaceId,
      conversationId,
    })) as RemoteSnapshot;
    const remoteScope = { subscriptionId: attached.subscriptionId };
    const localSession = opened;
    await host.dispatch('run.command', {
      workspaceId,
      sessionId: localSession.sessionId,
      input: '/swarm research 私有测试目标',
    });
    const swarm = await request('swarm.status', remoteScope);
    expect(swarm).toMatchObject({ run: { status: 'preview', total: 3, done: 0 } });
    expect(JSON.stringify(swarm)).not.toContain('私有测试目标');
    const { subscriptionId } = (await request('timeline.subscribe', {
      workspaceId,
      sessionId: conversationId,
    })) as { subscriptionId: string };
    const local = store.fetch({
      subject: 'local',
      sessionId: opened.sessionId,
      projectionId: 'local',
    });
    expect(local.headSeq).toBeGreaterThan(0);
    expect(JSON.stringify(local.items)).toContain('timeline-proof');
    const page = await request('timeline.fetch', { subscriptionId, sessionId: conversationId });
    expect(page).toMatchObject({
      headSeq: local.headSeq,
      items: local.items.map(({ seq }) => ({ seq })),
    });
    expect(JSON.stringify(page)).toContain('timeline-proof');
    expect(JSON.stringify(page)).not.toContain('private.txt');
  } finally {
    link.invalidate('TEST_DONE');
    await host.disconnect();
    await source.close();
    hub.close();
    store.close();
    await manager.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
