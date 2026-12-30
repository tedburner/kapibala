import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BotLeases } from '../src/host/bots/leases.js';
import { BotStore } from '../src/host/bots/store.js';

const homes: string[] = [];
function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-bot-store-'));
  homes.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('在第一个文件已落盘时退出，另一宿主恢复剩余写入，重复请求不二次执行', () => {
  const dir = home();
  const store = new BotStore(dir, {
    afterWrite: () => {
      throw Error('crash');
    },
  });
  const run = (s: BotStore) =>
    s.change('create-1', { name: 'hello' }, (tx) => {
      expect(tx.read('demo/profile.json')).toBeUndefined();
      tx.write('demo/profile.json', 'private');
      tx.write('registry.json', 'public');
      return { id: 'demo' };
    });
  expect(() => run(store)).toThrow('crash');
  const next = new BotStore(dir);
  expect(next.read('registry.json')).toBe('public');
  expect(run(next)).toEqual({ id: 'demo' });
  expect(() => next.change('create-1', { name: 'other' }, () => null)).toThrow(
    'OPERATION_CONFLICT',
  );
  expect(fs.readFileSync(path.join(dir, '.kapibala/bots/operations.jsonl'), 'utf8')).not.toContain(
    'private',
  );
});

it('恢复时保护人工改动并拒绝越界路径', () => {
  const dir = home();
  const store = new BotStore(dir, {
    afterWrite: () => {
      throw Error('crash');
    },
  });
  expect(() => store.read('../settings.json')).toThrow('BOT_PATH_DENIED');
  expect(() => store.read('demo/CON.md')).toThrow('BOT_PATH_DENIED');
  expect(() =>
    store.change('write-2', {}, (tx) => {
      tx.write('demo/profile.json', 'one');
      tx.write('demo/SOUL.md', 'two');
      return null;
    }),
  ).toThrow('crash');
  const soul = path.join(dir, '.kapibala/bots/demo/SOUL.md');
  fs.writeFileSync(soul, 'manual');
  expect(() => new BotStore(dir).read('demo/profile.json')).toThrow('BOT_RECOVERY_CONFLICT');
  expect(fs.readFileSync(soul, 'utf8')).toBe('manual');
});

it('两个宿主共享任务和巡检上限，接管者须确认旧运行已停止，旧代次不得提交', () => {
  const dir = home();
  let now = 100;
  const a = new BotLeases(new BotStore(dir), 'a', () => now);
  const b = new BotLeases(new BotStore(dir), 'b', () => now);
  const first = a.claim('demo', 'run1', 'task');
  const other = b.claim('demo', 'run2', 'task');
  b.claim('demo', 'run3', 'patrol');
  expect(() => a.claim('demo', 'run4', 'task')).toThrow('BOT_BUSY');
  expect(() => a.claim('demo', 'run5', 'patrol')).toThrow('BOT_BUSY');
  now = first.expiresAt;
  expect(() => b.claim('demo', 'run4', 'task')).toThrow('BOT_BUSY');
  b.reconcileStopped(first);
  const replacement = b.claim('demo', 'run4', 'task');
  expect(replacement.fencingToken).toBeGreaterThan(first.fencingToken);
  expect(() => a.release(first)).toThrow('BOT_LEASE_STALE');
  expect(() => a.renew(first)).toThrow('BOT_LEASE_STALE');
  expect(() => a.commit(first, (tx) => tx.write('demo/result', 'late'))).toThrow('BOT_LEASE_STALE');
  expect(() => b.renew(other)).toThrow('BOT_LEASE_STALE');
  b.commit(replacement, (tx) => tx.write('demo/result', 'ok'));
  expect(new BotStore(dir).read('demo/result')).toBe('ok');
});
