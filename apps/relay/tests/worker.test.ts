import { describe, expect, it, vi } from 'vitest';
import { RELAY_KIND_HEADER, deriveRouteKey } from '../src/core/route.js';
import worker from '../src/worker.js';

const route = 'abcdef0123456789';
const clientPath = `/v1/connect/${route}`;
const hostPath = `/v1/host/${route}`;
const registration = 'b'.repeat(64);

/** 用普通响应标记请求已到达隧道，Node 的 Response 无法模拟 Workers 的 101 升级。 */
function setup() {
  const forward = vi.fn(async (_request: Request) => new Response(null, { status: 204 }));
  const lookup = vi.fn((name: string) => ({ toString: () => name }));
  const env = {
    TUNNEL: { idFromName: lookup, get: () => ({ fetch: forward }) },
    RELAY_TOKEN: registration,
  };
  return { env, lookup, forward };
}

function upgrade(path: string, authorization?: string, protocol = 'https') {
  const headers = new Headers({ upgrade: 'websocket', [RELAY_KIND_HEADER]: 'host' });
  if (authorization) headers.set('Authorization', authorization);
  return new Request(`${protocol}://relay.example${path}`, { headers });
}

describe('Relay 主机密钥与零配置访问端', () => {
  it('健康检查公开且不反映密钥配置', async () => {
    const { env, lookup } = setup();
    const response = await worker.fetch(new Request('https://relay.example/healthz'), env);
    expect(await response.json()).toEqual({ status: 'ok', version: 1 });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('未配置、空白或超长的主机注册密钥关闭全部升级入口', async () => {
    const { env, lookup } = setup();
    for (const value of [undefined, '', '   ', 'a'.repeat(513)]) {
      const broken = {
        TUNNEL: env.TUNNEL,
        ...(value === undefined ? {} : { RELAY_TOKEN: value }),
      } as typeof env;
      for (const path of [clientPath, hostPath]) {
        const response = await worker.fetch(upgrade(path), broken);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'UNAVAILABLE' });
      }
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('访问端无需任何凭据即可接入，旧式 Authorization 不会被转发', async () => {
    const { env, lookup, forward } = setup();
    const response = await worker.fetch(upgrade(clientPath), env);
    expect(response.status).toBe(204);
    expect(lookup).toHaveBeenCalledWith(await deriveRouteKey(route));
    const [request] = forward.mock.calls[0];
    expect(request.headers.get(RELAY_KIND_HEADER)).toBe('client');
    expect(request.headers.get('authorization')).toBeNull();
    expect(request.headers.get('upgrade')).toBe('websocket');
    expect(request.url).not.toContain(route);

    const legacy = await worker.fetch(upgrade(clientPath, `Bearer ${'a'.repeat(64)}`), env);
    expect(legacy.status).toBe(204);
    expect(forward.mock.calls[1][0].headers.get('authorization')).toBeNull();
  });

  it('拒绝查询串和明文连接，不能在 URL 携带凭据', async () => {
    const { env, lookup } = setup();
    const secret = 'a'.repeat(64);
    for (const request of [
      upgrade(`${clientPath}?token=${secret}`),
      upgrade(clientPath, undefined, 'http'),
    ]) {
      const response = await worker.fetch(request, env);
      expect(response.ok).toBe(false);
      expect(await response.text()).not.toContain(secret);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('主机注册沿用首帧，Worker 只转发升级意图与角色', async () => {
    const { env, forward } = setup();
    const response = await worker.fetch(upgrade(hostPath), env);
    expect(response.status).toBe(204);
    expect(forward.mock.calls[0][0].headers.get(RELAY_KIND_HEADER)).toBe('host');
    expect(forward.mock.calls[0][0].headers.get('authorization')).toBeNull();
  });
});
