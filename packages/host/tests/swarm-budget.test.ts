import type { ModelProfile, ModelProvider } from '@kiturone/kapibala';
import { expect, it, vi } from 'vitest';
import { budgetGuard, createBudget } from '../src/host/swarm/budget.js';

const profile = {
  contextWindow: 100,
  maxOutputTokens: 20,
  pricing: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 2 },
} as ModelProfile;
it('预算在并发调用之前占用，按真实回执释放差额，价格未知拒绝请求', async () => {
  const ledger = createBudget(160, 'USD', 0.0002);
  const guard = budgetGuard((fn) => fn(ledger));
  const create = vi.fn(async function* () {
    yield { type: 'text_delta' as const, text: 'ok' };
    yield {
      type: 'message_stop' as const,
      usage: { totalTokens: 15, promptTokens: 10, completionTokens: 5 },
    };
  });
  const provider = { name: 'mock', create, assembleToolResults: () => [] } as ModelProvider;
  const call = (p = profile) => guard(p, provider).create({ messages: [] })[Symbol.asyncIterator]();
  const first = call();
  await first.next();
  await expect(call().next()).rejects.toThrow('SWARM_BUDGET');
  expect(create).toHaveBeenCalledTimes(1);
  await first.next();
  await first.next();
  expect(ledger.tokens).toBe(15);
  expect(ledger.micros).toBe(20);
  // 瞬时并发预留冲突不应永久锁死 ledger.blocked，前序结算后后续调用应继续可用
  expect(ledger.blocked).toBeUndefined();
  const second = call();
  await second.next();
  await second.next();
  await second.next();
  expect(ledger.tokens).toBe(30);
  await expect(call({ ...profile, pricing: undefined }).next()).rejects.toThrow(
    'SWARM_PRICE_UNKNOWN',
  );
  expect(ledger.blocked).toBe('SWARM_PRICE_UNKNOWN');
  ledger.blocked = undefined;
  const next = call();
  await next.next();
  await next.return?.();
  expect(ledger.tokens).toBeGreaterThan(100);
  await expect(call().next()).rejects.toThrow('SWARM_BUDGET');
  expect(ledger.blocked).toBe('SWARM_BUDGET');
});
