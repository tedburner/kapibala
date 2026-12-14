import { describe, expect, it } from 'vitest';
import {
  RELAY_ROUTE_ID_PATTERN,
  deriveRouteKey,
  deriveSourceKey,
  parseRelayPath,
} from '../src/core/route.js';

const ROUTE = 'abcdef0123456789';

describe('parseRelayPath', () => {
  it('识别主机与访问端入口', () => {
    expect(parseRelayPath(`/v1/host/${ROUTE}`)).toEqual({ kind: 'host', routeId: ROUTE });
    expect(parseRelayPath(`/v1/connect/${ROUTE}`)).toEqual({ kind: 'client', routeId: ROUTE });
  });

  it('拒绝非法形状与多余路径段', () => {
    const invalid = [
      '/v1/host/ABCDEF0123456789',
      '/v1/host/abc',
      `/v1/host/${'a'.repeat(65)}`,
      `/v1/host/${ROUTE}/extra`,
      `/v1/host/${ROUTE}/`,
      `/v1/other/${ROUTE}`,
      '/healthz',
      '',
    ];
    for (const pathname of invalid) expect(parseRelayPath(pathname)).toBeNull();
  });

  it('只接受小写字母与数字', () => {
    expect(RELAY_ROUTE_ID_PATTERN.test(`${ROUTE}-x`)).toBe(false);
    expect(RELAY_ROUTE_ID_PATTERN.test(ROUTE)).toBe(true);
  });
});

describe('deriveRouteKey', () => {
  it('输出稳定的 SHA-256 十六进制摘要', async () => {
    const key = await deriveRouteKey(ROUTE);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(await deriveRouteKey(ROUTE)).toBe(key);
    expect(await deriveRouteKey('abcdef0123456780')).not.toBe(key);
  });

  it('不泄露路由原文', async () => {
    const key = await deriveRouteKey(ROUTE);
    expect(key).not.toContain(ROUTE);
    expect(JSON.stringify({ key })).not.toContain(ROUTE);
  });
});

describe('deriveSourceKey', () => {
  it('输出 16 位摘要并归一化大小写与空白', async () => {
    const key = await deriveSourceKey(' 203.0.113.7 ');
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(await deriveSourceKey('203.0.113.7')).toBe(key);
    expect(await deriveSourceKey('203.0.113.8')).not.toBe(key);
  });

  it('缺失来源时仍返回稳定键', async () => {
    const key = await deriveSourceKey('');
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(await deriveSourceKey('')).toBe(key);
  });
});
