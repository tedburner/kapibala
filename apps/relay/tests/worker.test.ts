import { describe, expect, it, vi } from 'vitest';
import { RELAY_KIND_HEADER, deriveRouteKey } from '../src/core/route.js';
import worker from '../src/worker.js';

const route = 'abcdef0123456789';
const clientPath = `/v1/connect/${route}`;
const hostPath = `/v1/host/${route}`;
const access = 'a'.repeat(64);
const registration = 'b'.repeat(64);

/** 用普通响应标记请求已到达隧道，Node 的 Response 无法模拟 Workers 的 101 升级。 */
function setup() {
  const forward = vi.fn(async (_request: Request) => new Response(null, { status: 204 }));
  const lookup = vi.fn((name: string) => ({ toString: () => name }));
  const env = {
    TUNNEL: { idFromName: lookup, get: () => ({ fetch: forward }) },
    RELAY_TOKEN: registration,
    RELAY_ACCESS_TOKEN: access,
  };
  return { env, lookup, forward };
}

function upgrade(path: string, authorization?: string, protocol = 'https') {
  const headers = new Headers({ upgrade: 'websocket', [RELAY_KIND_HEADER]: 'host' });
  if (authorization) headers.set('Authorization', authorization);
  return new Request(`${protocol}://relay.example${path}`, { headers });
}

describe('Relay 访问令牌', () => {
  it('健康检查公开且不反映令牌配置', async () => {
    const { env, lookup } = setup();
    const response = await worker.fetch(new Request('https://relay.example/healthz'), env);
    expect(await response.json()).toEqual({ status: 'ok', version: 1 });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('未配置、空白、过短或与注册密钥相同的访问令牌均关闭接入', async () => {
    const { env, lookup } = setup();
    for (const value of [
      undefined,
      '',
      '   ',
      'short',
      'a'.repeat(513),
      `${'a'.repeat(33)}!`,
      registration,
    ]) {
      const response = await worker.fetch(upgrade(clientPath, `Bearer ${value || access}`), {
        ...env,
        RELAY_ACCESS_TOKEN: value,
      });
      expect(response.status).toBe(503);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('错误凭据不查找路由、不消耗合法访问端配额，不能用主机密钥代替', async () => {
    const { env, lookup, forward } = setup();
    for (const value of [
      undefined,
      access,
      `Basic ${access}`,
      `Bearer ${registration}`,
      `Bearer ${access.toUpperCase()}`,
      `Bearer ${access}x`,
      `Bearer ${access}, Bearer ${access}`,
    ]) {
      const response = await worker.fetch(upgrade(clientPath, value), env);
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      expect(await response.json()).toEqual({ error: 'UNAUTHORIZED' });
    }
    expect(lookup).not.toHaveBeenCalled();
    const response = await worker.fetch(upgrade(clientPath, `bearer ${access}`), env);
    expect(response.status).toBe(204);
    expect(lookup).toHaveBeenCalledWith(await deriveRouteKey(route));
    const [request] = forward.mock.calls[0];
    expect(request.headers.get(RELAY_KIND_HEADER)).toBe('client');
    expect(request.headers.get('authorization')).toBeNull();
    expect(request.headers.get('upgrade')).toBe('websocket');
    expect(request.url).not.toContain(route);
  });

  it('拒绝查询串和明文连接，不能在 URL 携带令牌', async () => {
    const { env, lookup } = setup();
    const header = `Bearer ${access}`;
    for (const request of [
      upgrade(`${clientPath}?token=${access}`, header),
      upgrade(clientPath, header, 'http'),
    ]) {
      const response = await worker.fetch(request, env);
      expect(response.ok).toBe(false);
      expect(await response.text()).not.toContain(access);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('令牌轮换后旧值立即无法发起新连接', async () => {
    const { env, forward } = setup();
    env.RELAY_ACCESS_TOKEN = 'c'.repeat(64);
    expect((await worker.fetch(upgrade(clientPath, `Bearer ${access}`), env)).status).toBe(401);
    expect(
      (await worker.fetch(upgrade(clientPath, `Bearer ${env.RELAY_ACCESS_TOKEN}`), env)).status,
    ).toBe(204);
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it('主机沿用首帧注册，在共用同一个密钥的错误配置下也拒绝注册', async () => {
    const { env, forward } = setup();
    expect((await worker.fetch(upgrade(hostPath), env)).status).toBe(204);
    expect(forward.mock.calls[0][0].headers.get(RELAY_KIND_HEADER)).toBe('host');
    const response = await worker.fetch(upgrade(hostPath), {
      ...env,
      RELAY_ACCESS_TOKEN: registration,
    });
    expect(response.status).toBe(503);
    expect(forward).toHaveBeenCalledTimes(1);
  });
});
