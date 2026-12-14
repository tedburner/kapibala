import { RELAY_HANDSHAKE_MS, RELAY_REGISTER_MS } from '@kiturone/kapibala-protocol/relay';
import { describe, expect, it } from 'vitest';
import { Tunnel } from '../src/tunnel.js';
import { connect, createFakeEnv, createFakeRuntime, send } from './fake-runtime.js';

const ROUTE_ID = 'abcdef0123456789';
const TOKEN = 'test-registration-token';
const CHILD_A = '0f8fad5b-d9cb-469f-a165-70867728950e';
const CHILD_B = '1c9e3b7a-2d4f-4a61-8b0c-5e6d7f809a1b';

function setup(): { runtime: ReturnType<typeof createFakeRuntime>; tunnel: Tunnel } {
  const runtime = createFakeRuntime();
  const tunnel = new Tunnel(runtime.state, createFakeEnv(TOKEN), {
    createPair: () => runtime.createPair(),
    now: () => runtime.clock.value,
  });
  return { runtime, tunnel };
}

type Setup = ReturnType<typeof setup>;

async function registerHost({ runtime, tunnel }: Setup) {
  const host = await connect(tunnel, runtime, 'host');
  await send(tunnel, host.server, { t: 'register', v: 1, routeId: ROUTE_ID, token: TOKEN });
  expect(host.server.lastFrame()).toEqual({ t: 'registered', v: 1 });
  return host;
}

describe('Tunnel 转发主流程', () => {
  it('注册、接入、阶段推进、双向转发与主机断开', async () => {
    const context = setup();
    const { runtime, tunnel } = context;
    const host = await registerHost(context);
    expect(host.server.closed).toBeNull();

    const child = await connect(tunnel, runtime, 'client');
    await send(tunnel, child.server, { t: 'data', childId: CHILD_A, d: 'c', payload: 'Y2xpZW50' });
    expect(host.server.lastFrame()).toMatchObject({ t: 'data', childId: CHILD_A, d: 'c' });

    await send(tunnel, host.server, { t: 'phase', childId: CHILD_A, phase: 'authorized' });
    await send(tunnel, host.server, { t: 'data', childId: CHILD_A, d: 'h', payload: 'aG9zdA==' });
    expect(child.server.lastFrame()).toMatchObject({ t: 'data', childId: CHILD_A, d: 'h' });

    await tunnel.webSocketClose(host.server);
    expect(child.server.lastFrame()).toMatchObject({
      t: 'close',
      childId: CHILD_A,
      reason: 'HOST_GONE',
    });
    expect(child.server.closed?.code).toBe(1008);
  });

  it('注册密钥错误时关闭主机连接，且不影响后续注册', async () => {
    const context = setup();
    const { runtime, tunnel } = context;
    const rejected = await connect(tunnel, runtime, 'host');
    await send(tunnel, rejected.server, { t: 'register', v: 1, routeId: ROUTE_ID, token: 'wrong' });
    expect(rejected.server.closed?.code).toBe(1008);
    expect(rejected.server.frames()).toEqual([]);

    const host = await registerHost(context);
    const child = await connect(tunnel, runtime, 'client');
    await send(tunnel, child.server, { t: 'data', childId: CHILD_A, d: 'c', payload: 'AA==' });
    expect(host.server.lastFrame()).toMatchObject({ t: 'data', childId: CHILD_A });
  });

  it('已注册主机冲突时拒绝后来者', async () => {
    const context = setup();
    const { runtime, tunnel } = context;
    await registerHost(context);
    const second = await tunnel.attach('host');
    expect(second).toMatchObject({ error: 409, code: 'HOST_CONFLICT' });
    expect(runtime.pairs).toHaveLength(1);
  });

  it('主机首帧不是注册帧时关闭连接', async () => {
    const context = setup();
    const { runtime, tunnel } = context;
    const host = await connect(tunnel, runtime, 'host');
    await send(tunnel, host.server, { t: 'phase', childId: CHILD_A, phase: 'authorized' });
    expect(host.server.closed?.reason).toBe('UNREGISTERED');
    // 关闭后让位，新主机可以正常注册。
    await registerHost(context);
  });

  it('握手槽满时拒绝新接入', async () => {
    const { tunnel } = setup();
    expect(await tunnel.attach('client')).toHaveProperty('client');
    expect(await tunnel.attach('client')).toHaveProperty('client');
    const third = await tunnel.attach('client');
    expect(third).toMatchObject({ error: 503, code: 'BUSY' });
  });
});

describe('Tunnel 槽位与流控', () => {
  it('待确认槽满时只关闭超额子连接，已在线连接继续转发', async () => {
    const context = setup();
    const { runtime, tunnel } = context;
    const host = await registerHost(context);

    const first = await connect(tunnel, runtime, 'client');
    await send(tunnel, first.server, { t: 'data', childId: CHILD_A, d: 'c', payload: 'AA==' });
    await send(tunnel, host.server, { t: 'phase', childId: CHILD_A, phase: 'pairing' });

    const second = await connect(tunnel, runtime, 'client');
    await send(tunnel, second.server, { t: 'data', childId: CHILD_B, d: 'c', payload: 'AA==' });
    await send(tunnel, host.server, { t: 'phase', childId: CHILD_B, phase: 'pairing' });

    expect(second.server.lastFrame()).toMatchObject({
      t: 'close',
      childId: CHILD_B,
      reason: 'SLOT_EXHAUSTED',
    });
    expect(second.server.closed?.code).toBe(1008);
    expect(first.server.closed).toBeNull();

    await send(tunnel, host.server, { t: 'data', childId: CHILD_A, d: 'h', payload: 'AA==' });
    expect(first.server.lastFrame()).toMatchObject({ t: 'data', childId: CHILD_A, d: 'h' });
  });

  it('未确认额度超限只关闭该子连接', async () => {
    const context = setup();
    const { runtime, tunnel } = context;
    const host = await registerHost(context);
    const child = await connect(tunnel, runtime, 'client');
    await send(tunnel, child.server, { t: 'data', childId: CHILD_A, d: 'c', payload: 'AA==' });
    await send(tunnel, host.server, { t: 'phase', childId: CHILD_A, phase: 'authorized' });

    const payload = 'A'.repeat(65_000);
    for (let index = 0; index < 16; index += 1) {
      await send(tunnel, host.server, { t: 'data', childId: CHILD_A, d: 'h', payload });
    }
    expect(child.server.closed).toBeNull();
    await send(tunnel, host.server, { t: 'data', childId: CHILD_A, d: 'h', payload });
    expect(child.server.lastFrame()).toMatchObject({
      t: 'close',
      childId: CHILD_A,
      reason: 'BACKPRESSURE',
    });
    expect(host.server.frames().at(-1)).toMatchObject({ t: 'close', childId: CHILD_A });
  });

  it('访问端到主机方向由 Worker 代发批量确认', async () => {
    const context = setup();
    const { runtime, tunnel } = context;
    const host = await registerHost(context);
    const child = await connect(tunnel, runtime, 'client');
    await send(tunnel, child.server, { t: 'data', childId: CHILD_A, d: 'c', payload: 'AA==' });
    await send(tunnel, host.server, { t: 'phase', childId: CHILD_A, phase: 'authorized' });

    for (let index = 0; index < 8; index += 1) {
      await send(tunnel, child.server, { t: 'data', childId: CHILD_A, d: 'c', payload: 'AA==' });
    }
    const credit = child.server.frames().find((frame) => frame.t === 'credit');
    expect(credit).toMatchObject({ t: 'credit', childId: CHILD_A, frames: 8 });
  });

  it('访问端确认主机方向数据后把确认转给主机', async () => {
    const context = setup();
    const { runtime, tunnel } = context;
    const host = await registerHost(context);
    const child = await connect(tunnel, runtime, 'client');
    await send(tunnel, child.server, { t: 'data', childId: CHILD_A, d: 'c', payload: 'AA==' });
    await send(tunnel, host.server, { t: 'phase', childId: CHILD_A, phase: 'authorized' });
    await send(tunnel, host.server, { t: 'data', childId: CHILD_A, d: 'h', payload: 'AAAA' });
    await send(tunnel, child.server, { t: 'credit', childId: CHILD_A, bytes: 4, frames: 1 });
    expect(host.server.lastFrame()).toMatchObject({ t: 'credit', childId: CHILD_A, frames: 1 });
  });
});

describe('Tunnel 期限与休眠恢复', () => {
  it('alarm 清理未注册主机', async () => {
    const context = setup();
    const { runtime, tunnel } = context;
    const host = await connect(tunnel, runtime, 'host');

    runtime.clock.value += RELAY_REGISTER_MS;
    await tunnel.alarm();

    expect(host.server.closed?.code).toBe(1008);
    expect(host.server.closed?.reason).toBe('TIMEOUT');
  });

  it('alarm 清理过期握手连接', async () => {
    const context = setup();
    const { runtime, tunnel } = context;
    await registerHost(context);
    const client = await connect(tunnel, runtime, 'client');

    runtime.clock.value += Math.max(RELAY_HANDSHAKE_MS, RELAY_REGISTER_MS);
    await tunnel.alarm();

    expect(client.server.lastFrame()).toMatchObject({ t: 'close', reason: 'TIMEOUT' });
    expect(client.server.closed?.code).toBe(1008);
  });

  it('唤醒后按 attachment 恢复已认证子连接', async () => {
    const context = setup();
    const { runtime, tunnel } = context;
    const host = await registerHost(context);
    const client = await connect(tunnel, runtime, 'client');
    await send(tunnel, client.server, { t: 'data', childId: CHILD_A, d: 'c', payload: 'AA==' });
    await send(tunnel, host.server, { t: 'phase', childId: CHILD_A, phase: 'authorized' });
    // 等尾部确认把访问端方向的欠账清干净，attachment 才会回到「无在途」。
    runtime.clock.value += 100;
    await send(tunnel, client.server, { t: 'ping', at: 1 });

    // 模拟休眠唤醒：新的 Durable Object 实例共享同一份连接与 attachment。
    const revived = new Tunnel(runtime.state, createFakeEnv(TOKEN), {
      createPair: () => runtime.createPair(),
      now: () => runtime.clock.value,
    });
    await send(revived, host.server, { t: 'data', childId: CHILD_A, d: 'h', payload: 'AA==' });
    expect(client.server.lastFrame()).toMatchObject({ t: 'data', childId: CHILD_A, d: 'h' });
  });

  it('唤醒时关闭仍带在途标记的子连接', async () => {
    const context = setup();
    const { runtime, tunnel } = context;
    const host = await registerHost(context);
    const client = await connect(tunnel, runtime, 'client');
    await send(tunnel, client.server, { t: 'data', childId: CHILD_A, d: 'c', payload: 'AA==' });
    await send(tunnel, host.server, { t: 'phase', childId: CHILD_A, phase: 'authorized' });
    await send(tunnel, host.server, { t: 'data', childId: CHILD_A, d: 'h', payload: 'AAAA' });

    const revived = new Tunnel(runtime.state, createFakeEnv(TOKEN), {
      createPair: () => runtime.createPair(),
      now: () => runtime.clock.value,
    });
    await send(revived, host.server, { t: 'ping', at: 1 });
    expect(client.server.closed?.reason).toBe('RESUME_REQUIRED');
    expect(host.server.frames()).toContainEqual({
      t: 'close',
      childId: CHILD_A,
      reason: 'WORKER_RESTART',
    });
  });
});

it('握手阶段只允许首次绑定，迟到关闭不影响复用同一标识的新连接', async () => {
  const ctx = setup();
  const { runtime, tunnel } = ctx;
  const host = await registerHost(ctx);
  const old = await connect(tunnel, runtime, 'client');
  const data = { t: 'data', childId: CHILD_A, d: 'c', payload: 'AA==' } as const;
  await send(tunnel, old.server, data);
  await send(tunnel, old.server, { ...data, childId: CHILD_B });
  expect(old.server.closed?.code).toBe(1008);
  expect(host.server.lastFrame()).toMatchObject({ t: 'close', childId: CHILD_A });
  const fresh = await connect(tunnel, runtime, 'client');
  await send(tunnel, fresh.server, data);
  await tunnel.webSocketClose(old.server);
  expect(fresh.server.closed).toBeNull();
  expect(host.server.lastFrame()).toMatchObject(data);
});
it('违规主机让位无需等待异步关闭回调', async () => {
  const ctx = setup();
  const host = await registerHost(ctx);
  await send(ctx.tunnel, host.server, { t: 'data', childId: CHILD_A, d: 'c', payload: 'AA==' });
  expect(await ctx.tunnel.attach('host')).toHaveProperty('client');
});

it('休眠恢复没有在线主机时回收遗留连接', async () => {
  const { runtime, tunnel } = setup();
  const client = await connect(tunnel, runtime, 'client');
  const revived = new Tunnel(runtime.state, createFakeEnv(TOKEN), {
    now: () => runtime.clock.value,
  });
  await revived.alarm();
  expect(client.server.closed?.reason).toBe('HOST_GONE');
});

it('关闭事件唤醒实例时，即使连接已不在快照中也通知主机', async () => {
  const ctx = setup();
  const { runtime, tunnel } = ctx;
  const host = await registerHost(ctx);
  const client = await connect(tunnel, runtime, 'client');
  await send(tunnel, client.server, { t: 'data', childId: CHILD_A, d: 'c', payload: 'AA==' });
  client.server.close();
  runtime.sockets.splice(runtime.sockets.indexOf(client.server), 1);
  const revived = new Tunnel(runtime.state, createFakeEnv(TOKEN), {
    now: () => runtime.clock.value,
  });
  await revived.webSocketClose(client.server);
  expect(host.server.lastFrame()).toMatchObject({ t: 'close', childId: CHILD_A });
});
