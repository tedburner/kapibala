import { describe, expect, it } from 'vitest';
import {
  RELAY_RATE_MAX_ACCEPTS,
  RELAY_RATE_MAX_ROUTES,
  RELAY_RATE_MAX_SOURCES,
  RELAY_RATE_WINDOW_MS,
  type RelayLimitDecision,
  RouteLimiterRegistry,
  SourceRateLimiter,
} from '../src/core/limit.js';

const T0 = 5_000_000;

function allows(limiter: SourceRateLimiter, source: string, now: number): boolean {
  return limiter.check(source, now).allowed;
}

function denial(decision: RelayLimitDecision): { reason: string; retryAfterSeconds: number } {
  if (decision.allowed) throw new Error('期望被拒绝，实际放行');
  return decision;
}

describe('来源限流窗口', () => {
  it('同一来源 60 秒内最多 6 次接入', () => {
    const limiter = new SourceRateLimiter();
    for (let index = 0; index < RELAY_RATE_MAX_ACCEPTS; index += 1) {
      expect(allows(limiter, 'source-a', T0)).toBe(true);
    }
    const denied = denial(limiter.check('source-a', T0));
    expect(denied.reason).toBe('RATE_LIMITED');
    expect(denied.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it('窗口过去后重新放行', () => {
    const limiter = new SourceRateLimiter();
    for (let index = 0; index < RELAY_RATE_MAX_ACCEPTS; index += 1) allows(limiter, 'source-a', T0);
    expect(allows(limiter, 'source-a', T0 + RELAY_RATE_WINDOW_MS - 1)).toBe(false);
    expect(allows(limiter, 'source-a', T0 + RELAY_RATE_WINDOW_MS)).toBe(true);
  });

  it('不同来源互不影响', () => {
    const limiter = new SourceRateLimiter();
    for (let index = 0; index < RELAY_RATE_MAX_ACCEPTS; index += 1) allows(limiter, 'source-a', T0);
    expect(allows(limiter, 'source-b', T0)).toBe(true);
  });

  it('来源表达到 128 条后拒绝新来源', () => {
    const limiter = new SourceRateLimiter();
    for (let index = 0; index < RELAY_RATE_MAX_SOURCES; index += 1) {
      expect(allows(limiter, `source-${index}`, T0)).toBe(true);
    }
    expect(limiter.size).toBe(RELAY_RATE_MAX_SOURCES);
    expect(denial(limiter.check('source-new', T0)).reason).toBe('SOURCE_TABLE_FULL');
  });

  it('已过期来源会被清理，为新来源腾出位置', () => {
    const limiter = new SourceRateLimiter();
    for (let index = 0; index < RELAY_RATE_MAX_SOURCES; index += 1) {
      allows(limiter, `source-${index}`, T0);
    }
    expect(allows(limiter, 'source-new', T0 + RELAY_RATE_WINDOW_MS)).toBe(true);
    expect(limiter.size).toBeLessThanOrEqual(RELAY_RATE_MAX_SOURCES);
  });

  it('被拒绝的尝试不写时间戳，不会自我延长封锁', () => {
    const limiter = new SourceRateLimiter();
    for (let index = 0; index < RELAY_RATE_MAX_ACCEPTS; index += 1) allows(limiter, 'source-a', T0);
    for (let step = 1; step <= 5; step += 1) {
      expect(allows(limiter, 'source-a', T0 + step * 1_000)).toBe(false);
    }
    expect(allows(limiter, 'source-a', T0 + RELAY_RATE_WINDOW_MS)).toBe(true);
  });
});

describe('按路由隔离', () => {
  it('一个路由被限流不影响另一个路由', () => {
    const registry = new RouteLimiterRegistry();
    for (let index = 0; index < RELAY_RATE_MAX_ACCEPTS; index += 1) {
      expect(registry.check('route-a', 'source-a', T0).allowed).toBe(true);
    }
    expect(registry.check('route-a', 'source-a', T0).allowed).toBe(false);
    expect(registry.check('route-b', 'source-a', T0).allowed).toBe(true);
  });

  it('路由表容量有上限', () => {
    const registry = new RouteLimiterRegistry();
    for (let index = 0; index < RELAY_RATE_MAX_ROUTES + 10; index += 1) {
      registry.check(`route-${index}`, 'source-a', T0);
    }
    expect(registry.size).toBeLessThanOrEqual(RELAY_RATE_MAX_ROUTES);
  });
});

it('路由表满后新路由从首次接入起连续计数', () => {
  const registry = new RouteLimiterRegistry();
  for (let i = 0; i < RELAY_RATE_MAX_ROUTES; i++) registry.check(String(i), 's', T0);
  for (let i = 0; i < RELAY_RATE_MAX_ACCEPTS; i++)
    expect(registry.check('new', 's', T0 + 1).allowed).toBe(true);
  expect(registry.check('new', 's', T0 + 1).allowed).toBe(false);
});
