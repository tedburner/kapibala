import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProfile, ModelProvider } from '@kiturone/kapibala';
import { afterEach, expect, it, vi } from 'vitest';
import { BotBudget } from '../src/host/bots/budget.js';
import { BotProfiles } from '../src/host/bots/profiles.js';
import { BotStore } from '../src/host/bots/store.js';
const dirs: string[] = [];
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-budget-'));
  dirs.push(dir);
  const api = new BotProfiles(new BotStore(dir), () => true);
  const { botId } = api.create('create', {
    name: 'guard',
    slug: 'guard',
    soul: 'test',
    dailyBudget: { amount: 0.0002, currency: 'USD', onUnknownPrice: 'block' },
  });
  api.setStatus('activate', botId, 1, 'active');
  let now = new Date(2026, 11, 28, 23, 59);
  const a = new BotBudget(new BotStore(dir), botId, () => now);
  const b = new BotBudget(new BotStore(dir), botId, () => now);
  const create = vi.fn(async function* () {
    yield { type: 'text_delta' as const, text: 'ok' };
    yield {
      type: 'message_stop' as const,
      usage: { totalTokens: 15, promptTokens: 10, completionTokens: 5 },
    };
  });
  const provider = { name: 'mock', create, assembleToolResults: () => [] } as ModelProvider;
  const profile = {
    contextWindow: 100,
    maxOutputTokens: 20,
    pricing: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 2 },
  } as ModelProfile;
  const call = (budget: BotBudget, p = profile) =>
    budget.guard(p, provider).create({ messages: [] })[Symbol.asyncIterator]();
  return {
    api,
    botId,
    a,
    b,
    call,
    profile,
    create,
    tomorrow: () => {
      now = new Date(2026, 11, 29, 0, 1);
    },
  };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
it('跨宿主预留、跨日结算回原日，缺 usage 时保留预留', async () => {
  const { a, b, call, tomorrow, create } = setup();
  const first = call(a);
  await first.next();
  await expect(call(b).next()).rejects.toThrow('BOT_BUDGET');
  expect(create).toHaveBeenCalledTimes(1);
  tomorrow();
  const second = call(b);
  await second.next();
  await second.return?.();
  await first.next();
  await first.next();
  expect(a.list()).toMatchObject([
    { spent: 20, reserved: 0 },
    { spent: 0, reserved: 140 },
  ]);
  await expect(call(a).next()).rejects.toThrow('BOT_BUDGET');
});
it('未知或异币种默认拒绝，显式告警只记录未计价请求，暂停后拒绝新调用', async () => {
  const { a, api, botId, call, profile, create } = setup();
  const missing = { ...profile, pricing: undefined };
  await expect(call(a, missing).next()).rejects.toThrow('BOT_PRICE_UNKNOWN');
  await expect(
    call(a, { ...profile, pricing: { ...profile.pricing!, currency: 'CNY' } }).next(),
  ).rejects.toThrow('BOT_PRICE_UNKNOWN');
  expect(create).not.toHaveBeenCalled();
  api.update('warn', botId, 2, {
    dailyBudget: { amount: 1, currency: 'USD', onUnknownPrice: 'warn_only' },
  });
  const iter = call(a, missing);
  await iter.next();
  await iter.return?.();
  expect(a.list()).toMatchObject([{ unpriced: 1 }]);
  api.setStatus('pause', botId, 3, 'paused');
  await expect(call(a).next()).rejects.toThrow('BOT_PAUSED');
});
