import {
  MessageSendParams,
  OperationGetParams,
  type TimelineItem,
} from '@kiturone/kapibala-protocol/remote';
import { describe, expect, it, vi } from 'vitest';
import {
  ClientRuntime,
  type DaemonConnection,
  type DaemonTransport,
  NormalizedTransportError,
  OwnedSubscriptions,
  type RouteTarget,
  type TransportErrorCode,
} from '../src/index.js';

function makeItem(seq: number, overrides: Partial<TimelineItem> = {}): TimelineItem {
  return {
    sessionId: 'sess-1',
    epoch: 1,
    seq,
    itemIndex: 0,
    turnId: 'turn-1',
    kind: 'assistant_delta',
    messageId: 'msg-1',
    blockId: 'blk-1',
    text: `chunk-${seq}`,
    createdAt: 1000 + seq,
    ...overrides,
  };
}

class FakeConnection implements DaemonConnection {
  private readonly eventHandlers = new Set<
    (method: string, subscriptionId: string | null, seq: number | null, params: unknown) => void
  >();
  private readonly closeHandlers = new Set<(code: TransportErrorCode) => void>();
  closed = false;
  closeReason?: string;

  constructor(
    public readonly route: RouteTarget,
    private readonly onRequest: (method: string, params: unknown) => Promise<unknown>,
  ) {}

  request<T = unknown>(method: string, params: unknown): Promise<T> {
    return this.onRequest(method, params) as Promise<T>;
  }

  onEvent(
    listener: (
      method: string,
      subscriptionId: string | null,
      seq: number | null,
      params: unknown,
    ) => void,
  ): () => void {
    this.eventHandlers.add(listener);
    return () => this.eventHandlers.delete(listener);
  }

  onClose(listener: (code: TransportErrorCode) => void): () => void {
    this.closeHandlers.add(listener);
    return () => this.closeHandlers.delete(listener);
  }

  close(reason?: string): void {
    this.closed = true;
    this.closeReason = reason;
  }

  pushEvent(
    method: string,
    subscriptionId: string | null,
    seq: number | null,
    params: unknown,
  ): void {
    for (const h of [...this.eventHandlers]) h(method, subscriptionId, seq, params);
  }

  simulateClose(code: TransportErrorCode): void {
    this.closed = true;
    for (const h of [...this.closeHandlers]) h(code);
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe('OwnedSubscriptions', () => {
  it('支持三页原子 reset 追赶、合帧连续性校验与工具终态防回滚', async () => {
    const subs = new OwnedSubscriptions();
    let restoredCount = 0;
    const states: number[] = [];

    subs.subscribe('sess-1', {
      onStateChange: (s) => states.push(s.items.length),
      onRestored: () => {
        restoredCount += 1;
      },
    });

    const subId = '11111111-1111-4111-8111-111111111111';
    const conn = new FakeConnection(
      { kind: 'local', url: 'ws://127.0.0.1:1/local' },
      async (method, params) => {
        if (method === 'timeline.subscribe') {
          return {
            subscriptionId: subId,
            sessionId: 'sess-1',
            epoch: 1,
            projectionId: 'proj-a',
            headSeq: 3,
          };
        }
        if (method === 'timeline.fetch') {
          const p = params as { pageToken?: string };
          if (!p.pageToken) {
            return {
              mode: 'reset',
              reason: 'initial',
              epoch: 1,
              projectionId: 'proj-a',
              headSeq: 3,
              items: [makeItem(1)],
              hasMore: true,
              nextPageToken: 'p2',
            };
          }
          if (p.pageToken === 'p2') {
            return {
              mode: 'reset',
              reason: 'initial',
              epoch: 1,
              projectionId: 'proj-a',
              headSeq: 3,
              items: [makeItem(2)],
              hasMore: true,
              nextPageToken: 'p3',
            };
          }
          return {
            mode: 'reset',
            reason: 'initial',
            epoch: 1,
            projectionId: 'proj-a',
            headSeq: 3,
            items: [
              makeItem(3, {
                kind: 'tool_call',
                toolCallId: 'tool-1',
                terminal: true,
                text: undefined,
                payload: { status: 'done' },
              }),
            ],
            hasMore: false,
          };
        }
        return {};
      },
    );

    const gen = subs.attachConnection(conn);
    await flushMicrotasks();

    expect(restoredCount).toBe(1);
    expect(subs.getState('sess-1')?.lastSeq).toBe(3);
    expect(subs.getState('sess-1')?.items).toHaveLength(3);

    // 合帧（prevSeq = 3, seq = 5）应被接受；且针对已终态 tool-1 的迟到非终态更新应被忽略
    subs.handleEvent(gen, 'timeline.delta', subId, {
      sessionId: 'sess-1',
      epoch: 1,
      prevSeq: 3,
      seq: 5,
      items: [
        makeItem(4, {
          kind: 'tool_call',
          toolCallId: 'tool-1',
          terminal: false,
          text: undefined,
          payload: { status: 'running' },
        }),
        makeItem(5),
      ],
    });
    expect(subs.getState('sess-1')?.lastSeq).toBe(5);
    expect(subs.getState('sess-1')?.items).toHaveLength(4);
    expect(states[states.length - 1]).toBe(4);
  });

  it('引导期超过 128 帧触发缓冲溢出并从已应用水位重拉补齐', async () => {
    const subs = new OwnedSubscriptions();
    subs.subscribe('sess-1', { onStateChange: () => {} });

    const subId = '22222222-2222-4222-8222-222222222222';
    let fetchCalls = 0;
    let releaseFirstFetch!: () => void;
    const firstFetchGate = new Promise<void>((resolve) => {
      releaseFirstFetch = resolve;
    });

    const conn = new FakeConnection(
      { kind: 'local', url: 'ws://127.0.0.1:1/local' },
      async (method) => {
        if (method === 'timeline.subscribe') {
          return {
            subscriptionId: subId,
            sessionId: 'sess-1',
            epoch: 1,
            projectionId: 'proj-a',
            headSeq: 1,
          };
        }
        if (method === 'timeline.fetch') {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            await firstFetchGate;
            return {
              mode: 'reset',
              reason: 'initial',
              epoch: 1,
              projectionId: 'proj-a',
              headSeq: 1,
              items: [makeItem(1)],
              hasMore: false,
            };
          }
          return {
            mode: 'delta',
            epoch: 1,
            projectionId: 'proj-a',
            headSeq: 130,
            prevSeq: 1,
            throughSeq: 130,
            items: [makeItem(130)],
            hasMore: false,
          };
        }
        return {};
      },
    );

    const gen = subs.attachConnection(conn);
    await flushMicrotasks();

    // 在首次 fetch 尚未返回前推入 129 帧触发缓冲溢出
    for (let seq = 2; seq <= 130; seq++) {
      subs.handleEvent(gen, 'timeline.delta', subId, {
        sessionId: 'sess-1',
        epoch: 1,
        prevSeq: seq - 1,
        seq,
        items: [makeItem(seq)],
      });
    }

    releaseFirstFetch();
    await flushMicrotasks();

    expect(fetchCalls).toBe(2);
    expect(subs.getState('sess-1')?.lastSeq).toBe(130);
    expect(subs.getState('sess-1')?.status).toBe('live');
  });
});

describe('ClientRuntime 多线路选路、切回与操作回执', () => {
  it('DNS 失败自动回退到下一条线路；TLS 证书错误立即安全熔断不继续切换', async () => {
    const dialed: string[] = [];
    const relayConn = new FakeConnection(
      { kind: 'relay', url: 'wss://relay.example.com', routeId: 'abcdef1234567890' },
      async () => ({}),
    );

    const transport: DaemonTransport = {
      connect: async (target) => {
        dialed.push(target.kind);
        if (target.kind === 'lan') throw new NormalizedTransportError('network_unreachable');
        if (target.kind === 'tailscale') throw new NormalizedTransportError('dns_failed');
        return relayConn;
      },
    };

    const runtime = new ClientRuntime({
      transport,
      randomId: () => 'op-1',
      probeIntervalMs: 0,
      routeConfig: {
        mode: 'remote',
        routes: {
          revision: 1,
          lan: { url: 'ws://192.168.1.5:4000/kapibala', updatedAt: 1 },
          tailscale: { url: 'wss://box.tail.ts.net/kapibala', updatedAt: 1 },
          relay: {
            url: 'wss://relay.example.com',
            routeId: 'abcdef1234567890',
            updatedAt: 1,
          },
        },
      },
    });

    runtime.start();
    await flushMicrotasks();
    expect(dialed).toEqual(['lan', 'tailscale', 'relay']);
    expect(runtime.state.phase).toBe('connected');
    expect(runtime.state.activeRoute).toBe('relay');
    runtime.stop();

    // TLS 错误必须熔断，不得回退到 Relay
    const tlsDialed: string[] = [];
    const tlsRuntime = new ClientRuntime({
      transport: {
        connect: async (target) => {
          tlsDialed.push(target.kind);
          if (target.kind === 'tailscale') throw new NormalizedTransportError('tls_error');
          return relayConn;
        },
      },
      randomId: () => 'op-2',
      probeIntervalMs: 0,
      routeConfig: {
        mode: 'remote',
        routes: {
          revision: 1,
          tailscale: { url: 'wss://box.tail.ts.net/kapibala', updatedAt: 1 },
          relay: {
            url: 'wss://relay.example.com',
            routeId: 'abcdef1234567890',
            updatedAt: 1,
          },
        },
      },
    });
    tlsRuntime.start();
    await flushMicrotasks();
    expect(tlsDialed).toEqual(['tailscale']);
    expect(tlsRuntime.state.phase).toBe('security_aborted');
    expect(tlsRuntime.state.lastError).toBe('tls_error');
    tlsRuntime.stop();
  });

  it('存在在途写入时推迟 Make-before-Break 切回，排空后原子切至 LAN', async () => {
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const relayConn = new FakeConnection(
      { kind: 'relay', url: 'wss://relay.example.com', routeId: 'abcdef1234567890' },
      async (method) => {
        if (method === 'message.send') {
          await writeGate;
          return { accepted: true };
        }
        return {};
      },
    );
    const lanConn = new FakeConnection(
      { kind: 'lan', url: 'ws://192.168.1.5:4000/kapibala' },
      async () => ({}),
    );

    let lanAvailable = false;
    const runtime = new ClientRuntime({
      transport: {
        connect: async (target) => {
          if (target.kind === 'lan') {
            if (!lanAvailable) throw new NormalizedTransportError('network_unreachable');
            return lanConn;
          }
          return relayConn;
        },
      },
      randomId: () => 'op-write-1',
      probeIntervalMs: 0,
      routeConfig: {
        mode: 'remote',
        routes: {
          revision: 1,
          lan: { url: 'ws://192.168.1.5:4000/kapibala', updatedAt: 1 },
          relay: {
            url: 'wss://relay.example.com',
            routeId: 'abcdef1234567890',
            updatedAt: 1,
          },
        },
      },
    });

    runtime.start();
    await flushMicrotasks();
    expect(runtime.state.activeRoute).toBe('relay');

    // 发起一个在途写入
    const writePromise = runtime.submitOperation('message.send', { text: 'hi' });
    expect(runtime.hasInflightOperations()).toBe(true);

    // 此时 LAN 恢复，但存在在途写入，必须推迟切回
    lanAvailable = true;
    const switchedDuringWrite = await runtime.probeHigherPriorityRoute();
    expect(switchedDuringWrite).toBe(false);
    expect(runtime.state.activeRoute).toBe('relay');

    // 写入排空后，允许原子切回 LAN 并释放旧连接
    releaseWrite();
    await writePromise;
    expect(runtime.hasInflightOperations()).toBe(false);

    const switchedAfterWrite = await runtime.probeHigherPriorityRoute();
    expect(switchedAfterWrite).toBe(true);
    expect(runtime.state.activeRoute).toBe('lan');
    expect(relayConn.closed).toBe(true);
    expect(relayConn.closeReason).toBe('ROUTE_UPGRADED');
    runtime.stop();
  });

  it('ACK 丢失登记为 uncertain，重连后调用 operation.get 核对且不静默重发', async () => {
    const sendCalls = vi.fn();
    let reconnectCount = 0;
    const firstConn = new FakeConnection(
      { kind: 'local', url: 'ws://127.0.0.1:1/local' },
      async (method, params) => {
        if (method === 'message.send') {
          MessageSendParams.parse(params);
          sendCalls();
          throw new NormalizedTransportError('transport_closed');
        }
        return {};
      },
    );
    const secondConn = new FakeConnection(
      { kind: 'local', url: 'ws://127.0.0.1:1/local' },
      async (method, params) => {
        if (method === 'operation.get') {
          expect(OperationGetParams.parse(params)).toEqual({
            subscriptionId: 'f417a9fb-c616-4e88-8cbe-da9f7c83a469',
            operationId: '62627e12-c20c-45eb-be4f-d54108bf6aec',
          });
          return { status: 'accepted' };
        }
        return {};
      },
    );

    const runtime = new ClientRuntime({
      transport: {
        connect: async () => {
          reconnectCount += 1;
          return reconnectCount === 1 ? firstConn : secondConn;
        },
      },
      randomId: () => '62627e12-c20c-45eb-be4f-d54108bf6aec',
      restoreOperationSubscription: async () => 'f417a9fb-c616-4e88-8cbe-da9f7c83a469',
      routeConfig: { mode: 'local', localUrl: 'ws://127.0.0.1:1/local' },
    });

    runtime.start();
    await flushMicrotasks();

    await expect(
      runtime.submitOperation('message.send', {
        text: 'hello',
        subscriptionId: 'e9ebc9f8-0078-42e8-87c5-cc77d80451f9',
      }),
    ).rejects.toThrow();
    expect(runtime.state.pendingOperations[0]?.status).toBe('uncertain');
    expect(sendCalls).toHaveBeenCalledTimes(1);

    // 触发断线并立即通过网络恢复重连
    firstConn.simulateClose('transport_closed');
    runtime.onNetworkResumed();
    await flushMicrotasks();

    expect(sendCalls).toHaveBeenCalledTimes(1);
    expect(runtime.state.pendingOperations[0]?.status).toBe('accepted');
    runtime.stop();
  });
});

it.each(['grant_narrowed', 'resyncRequired'])('首次取页未完成时处理 %s', async (reason) => {
  const subscriptionId = '11111111-1111-4111-8111-111111111111';
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let fetches = 0;
  const resume = vi.fn();
  const connection = new FakeConnection(
    { kind: 'local', url: 'ws://127.0.0.1:1/local' },
    async (method) => {
      if (method === 'timeline.subscribe')
        return { subscriptionId, projectionId: 'p', sessionId: 'sess-1', epoch: 1, headSeq: 1 };
      if (method === 'timeline.resume') {
        resume();
        return { status: 'live', headSeq: 2 };
      }
      if (method === 'timeline.fetch') {
        fetches++;
        await gate;
        return {
          mode: 'reset',
          reason: 'initial',
          epoch: 1,
          projectionId: 'p',
          headSeq: fetches,
          items: [makeItem(fetches)],
          hasMore: false,
        };
      }
      return {};
    },
  );
  const subs = new OwnedSubscriptions();
  subs.subscribe('sess-1', { onStateChange: () => {} });
  const gen = subs.attachConnection(connection);
  await flushMicrotasks();
  expect(fetches).toBe(1);
  if (reason === 'grant_narrowed')
    subs.handleEvent(gen, 'timeline.invalidated', subscriptionId, {
      sessionId: 'sess-1',
      epoch: 1,
      projectionId: 'p',
      reason,
    });
  else
    subs.handleEvent(gen, 'timeline.resyncRequired', subscriptionId, {
      sessionId: 'sess-1',
      epoch: 1,
      latestSeq: 2,
    });
  release();
  await vi.waitFor(() =>
    expect(subs.getState('sess-1')).toMatchObject(
      reason === 'grant_narrowed'
        ? { status: 'revoked', items: [], lastSeq: 0 }
        : { status: 'live', lastSeq: 2 },
    ),
  );
  expect(resume).toHaveBeenCalledTimes(reason === 'grant_narrowed' ? 0 : 1);
});

it('候选认证失败时保留健康中继，并在网络恢复后继续阻止后台试拨', async () => {
  const relay = new FakeConnection(
    { kind: 'relay', url: 'wss://relay.example.com', routeId: 'abcdef1234567890' },
    async () => ({}),
  );
  let attempts = 0;
  const runtime = new ClientRuntime({
    transport: {
      connect: async (target) => {
        if (target.kind === 'lan')
          throw new NormalizedTransportError(
            ++attempts === 1 ? 'network_unreachable' : 'tls_error',
          );
        return relay;
      },
    },
    routeConfig: {
      mode: 'remote',
      routes: {
        revision: 1,
        lan: { url: 'ws://192.168.1.5:4000/kapibala', updatedAt: 1 },
        relay: { url: 'wss://relay.example.com', routeId: 'abcdef1234567890', updatedAt: 1 },
      },
    },
    randomId: () => crypto.randomUUID(),
    probeIntervalMs: 0,
  });
  runtime.start();
  await flushMicrotasks();
  expect(await runtime.probeHigherPriorityRoute()).toBe(false);
  runtime.onNetworkResumed();
  await flushMicrotasks();
  expect(attempts).toBe(2);
  expect(runtime.state.activeRoute).toBe('relay');
  expect(relay.closed).toBe(false);
  runtime.stop();
});
