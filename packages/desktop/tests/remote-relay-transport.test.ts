import {
  RELAY_MAX_PENDING_BYTES,
  RELAY_MAX_PENDING_FRAMES,
  RELAY_REGISTER_MS,
  type RelayFrame,
} from '@kiturone/kapibala-protocol/relay';
import { afterEach, expect, it, vi } from 'vitest';
import { RemoteHostClient } from '../src/main/remote/client.js';
import { RelayHostTunnel, type RelayVirtualSocket } from '../src/main/remote/relay-host.js';

const relayUrl = 'wss://relay.example.org';
const routeId = 'a'.repeat(32);

class TestSocket extends EventTarget {
  readyState = 1;
  sent: RelayFrame[] = [];
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  receive(frame: RelayFrame) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
  }
  close(_code: number, reason: string) {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event('close'), { reason }));
  }
}

function startHost() {
  vi.useFakeTimers();
  const sockets: TestSocket[] = [];
  const children: RelayVirtualSocket[] = [];
  const states: string[] = [];
  const tunnel = new RelayHostTunnel({
    relayUrl,
    routeId,
    token: 'test',
    socketFactory: () => {
      const socket = new TestSocket();
      sockets.push(socket);
      return socket;
    },
    onConnection: (child) => children.push(child),
    onState: (state, error) => states.push(error ?? state),
  });
  tunnel.start();
  const socket = sockets[0]!;
  socket.dispatchEvent(new Event('open'));
  return { tunnel, socket, sockets, states, children };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('注册回执前不显示在线、不接收子连接，注册超时后退避重试，错误密钥停止重连', () => {
  const { socket, sockets, states, children, tunnel } = startHost();
  expect(socket.sent[0]?.t).toBe('register');
  socket.receive({ t: 'data', d: 'c', childId: crypto.randomUUID(), payload: 'AA==' });
  expect(children).toHaveLength(0);
  expect(states).toEqual(['connecting']);
  vi.advanceTimersByTime(RELAY_REGISTER_MS);
  expect(states.at(-1)).toBe('REGISTER_TIMEOUT');
  vi.advanceTimersByTime(1000);
  const retry = sockets[1]!;
  retry.dispatchEvent(new Event('open'));
  socket.receive({ t: 'registered', v: 1 });
  retry.close(1008, 'BAD_TOKEN');
  vi.advanceTimersByTime(90000);
  expect(states).toEqual(['connecting', 'REGISTER_TIMEOUT', 'connecting', 'BAD_TOKEN']);
  expect(sockets).toHaveLength(2);
  tunnel.close();
});

it('仅匹配的 pong 延长存活期限，无响应时清理子连接并重新注册', () => {
  const { socket, sockets, states, children, tunnel } = startHost();
  socket.receive({ t: 'registered', v: 1 });
  socket.receive({ t: 'data', d: 'c', childId: crypto.randomUUID(), payload: 'AA==' });
  const closed = vi.fn();
  children[0]!.onClose(closed);
  vi.advanceTimersByTime(25000);
  const ping = socket.sent.at(-1);
  if (ping?.t !== 'ping') throw new Error('PING_MISSING');
  socket.receive({ t: 'pong', at: ping.at });
  vi.advanceTimersByTime(60000);
  expect(states.at(-1)).toBe('connected');
  socket.receive({ t: 'pong', at: ping.at });
  vi.advanceTimersByTime(15000);
  expect(states.at(-1)).toBe('HEARTBEAT_TIMEOUT');
  expect(closed).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1000);
  expect(sockets).toHaveLength(2);
  tunnel.close();
  vi.advanceTimersByTime(90000);
  expect(sockets).toHaveLength(2);
});

it('延迟确认时同时遵守字节和帧数窗口，独立排队并按序排空', () => {
  const { socket, children, tunnel } = startHost();
  socket.receive({ t: 'registered', v: 1 });
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  for (const childId of [first, second])
    socket.receive({ t: 'data', d: 'c', childId, payload: 'AA==' });
  const frames = (id: string) =>
    socket.sent.filter(
      (f): f is Extract<RelayFrame, { t: 'data' }> => f.t === 'data' && f.childId === id,
    );
  const input = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < input.length; i++) input[i] = i % 251;
  children[0]!.send(input);
  const pending = frames(first);
  const bytes = pending.reduce((sum, frame) => sum + frame.payload.length, 0);
  expect(bytes).toBeLessThanOrEqual(RELAY_MAX_PENDING_BYTES);
  expect(bytes).toBeGreaterThan(950000);
  for (let i = 0; i < 65; i++) children[1]!.send(Uint8Array.of(i));
  expect(frames(second)).toHaveLength(RELAY_MAX_PENDING_FRAMES);
  socket.receive({ t: 'credit', childId: first, bytes, frames: pending.length });
  expect(Buffer.concat(frames(first).map((f) => Buffer.from(f.payload, 'base64')))).toEqual(input);
  expect(frames(second)).toHaveLength(64);
  socket.receive({ t: 'credit', childId: second, bytes: 4, frames: 1 });
  expect(frames(second)).toHaveLength(65);
  for (let i = 0; i < 1025; i++) children[1]!.send(Uint8Array.of(0));
  expect(socket.sent.at(-1)).toMatchObject({ t: 'close', childId: second, reason: 'BACKPRESSURE' });
  children[0]!.send(Uint8Array.of(1));
  expect(socket.sent.at(-1)).toMatchObject({ t: 'data', childId: first });
  tunnel.close();
});

it.each([
  ['CERT_HAS_EXPIRED', false],
  ['ERR_TLS_CERT_ALTNAME_INVALID', false],
  ['UNKNOWN', false],
  ['ECONNREFUSED', true],
  ['ENOTFOUND', true],
] as const)('WSS 建连失败 %s 时仅明确网络故障允许回退', async (code, fallback) => {
  vi.stubGlobal(
    'WebSocket',
    class extends EventTarget {
      constructor() {
        super();
        queueMicrotask(() =>
          this.dispatchEvent(Object.assign(new Event('error'), { error: { cause: { code } } })),
        );
      }
    },
  );
  const factory = vi.fn(() => {
    throw new Error('TEST_FALLBACK');
  });
  const client = new RemoteHostClient({
    url: 'wss://host.example.ts.net/kapibala',
    relayUrl,
    relayRouteId: routeId,
    relaySocketFactory: factory,
    hostStaticKey: new Uint8Array(32),
    deviceSecretKey: new Uint8Array(32),
    deviceName: 'Guest',
    onEvent: () => {},
    onPhase: () => {},
  });
  await client.connect();
  expect(factory).toHaveBeenCalledTimes(fallback ? 1 : 0);
  expect(client.state.reason).toBe(
    fallback
      ? 'TEST_FALLBACK'
      : code === 'UNKNOWN'
        ? 'TLS_CONNECTION_FAILED'
        : 'TLS_VERIFICATION_FAILED',
  );
});
