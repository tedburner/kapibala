import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BotMemory } from '../src/host/bots/memory.js';
import { BotProfiles } from '../src/host/bots/profiles.js';
import { BotStore } from '../src/host/bots/store.js';
const dirs: string[] = [];
function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-bmem-'));
  dirs.push(home);
  const store = new BotStore(home);
  const api = new BotProfiles(store, () => true);
  const { botId } = api.create('create', {
    name: 'a',
    slug: 'test',
    soul: 'test',
    allowedProjectKeys: ['alpha', 'beta'],
  });
  api.setStatus('start', botId, 1, 'active');
  const memory = new BotMemory(store, () => true);
  const source = { botId, projectKey: 'alpha', sourceSessionId: 's1', sourceTriggerId: 't1' };
  const propose = (proposedMarkdown: string) =>
    memory.propose(source, { proposedMarkdown, rationale: 'build' });
  return { memory, propose, api, store, botId, source };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
it('提议只写外键，用户编辑后重检，跨项目隔离，按采纳顺序撤销', () => {
  const { memory, propose, store, api, botId } = setup();
  const a = propose('alpha only');
  expect(store.read(`${botId}/inbox.json`)).not.toContain('alpha only');
  expect(memory.read(botId, 'alpha')).toBe('');
  expect(() => memory.resolve('unsafe', botId, a, 'apply', `sk-${'x'.repeat(48)}`)).toThrow();
  memory.resolve('first', botId, a, 'apply');
  memory.resolve('first', botId, a, 'apply');
  expect(memory.read(botId, 'beta')).toBe('');
  expect(memory.read(botId, 'alpha')).toBe('alpha only');
  const b = propose('new');
  memory.resolve('second', botId, b, 'apply');
  expect(() => memory.revert('out-of-order', botId, a)).toThrow('MEMORY_NOT_LATEST');
  memory.revert('undo-b', botId, b);
  expect(memory.read(botId, 'alpha')).toBe('alpha only');
  memory.revert('undo-a', botId, a);
  expect(memory.read(botId, 'alpha')).toBe('');
  expect(api.get(botId).memoryEpoch).toBe(4);
});
it('人工修改使待审批覆盖和撤销均失败，人工变更只递增一次代次', () => {
  const { memory, propose, store, api, botId, source } = setup();
  const a = propose('a');
  memory.resolve('apply', botId, a, 'apply');
  const b = propose('b');
  store.transact((tx) => tx.write(`${botId}/memory/projects/alpha/MEMORY.md`, 'manual'));
  expect(() => memory.resolve('conflict', botId, b, 'apply')).toThrow('MEMORY_CONFLICT_MODIFIED');
  expect(() => memory.revert('revert', botId, a)).toThrow('MEMORY_CONFLICT_MODIFIED');
  expect(memory.read(botId, 'alpha')).toBe('manual');
  expect(memory.read(botId, 'alpha')).toBe('manual');
  expect(api.get(botId).memoryEpoch).toBe(2);
  expect(() =>
    memory.propose({ ...source, projectKey: 'gamma' }, { proposedMarkdown: 'x', rationale: 'x' }),
  ).toThrow('BOT_PROJECT_DENIED');
});
