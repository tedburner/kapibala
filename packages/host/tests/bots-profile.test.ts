import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BotProfiles } from '../src/host/bots/profiles.js';
import { BotStore } from '../src/host/bots/store.js';
const dirs: string[] = [];
function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-bots-'));
  dirs.push(home);
  const store = new BotStore(home);
  return { home, store, api: new BotProfiles(store, (key) => key === 'trusted') };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
it('恢复索引并拒绝未信任项目、重复标识和过期修订，归档不可唤醒', () => {
  const { api, home, store } = setup();
  const draft = { slug: 'ci', name: 'CI', soul: '关注失败构建', allowedProjectKeys: ['trusted'] };
  expect(() => api.create('bad', { ...draft, allowedProjectKeys: ['private'] })).toThrow(
    'BOT_PROJECT_DENIED',
  );
  const { botId } = api.create('op1', draft);
  expect(api.create('op1', draft).botId).toBe(botId);
  expect(() => api.create('op2', draft)).toThrow('BOT_SLUG_CONFLICT');
  api.update('op3', botId, 1, { name: 'CI 守卫' });
  expect(() => api.update('op4', botId, 1, { name: 'oops' })).toThrow('BOT_REVISION_CONFLICT');
  fs.unlinkSync(path.join(home, '.kapibala/bots/registry.json'));
  expect(api.list()).toMatchObject([{ botId, name: 'CI 守卫', profileRevision: 2 }]);
  expect(store.read('registry.json')).toContain(botId);
  api.setStatus('op5', botId, 2, 'archived');
  expect(() => api.setStatus('op6', botId, 3, 'active')).toThrow('BOT_ARCHIVED');
});
it('内置模板和导入只能产生未授权的暂停身份，禁止注入本机权限与凭据', () => {
  const { api } = setup();
  expect(api.templates()).toHaveLength(3);
  const { botId } = api.create('one', {
    ...api.templates()[0]!,
    slug: 'old',
    allowedProjectKeys: ['trusted'],
  });
  const data = api.export(botId);
  expect(JSON.stringify(data)).not.toContain('trusted');
  expect(JSON.stringify(data)).not.toContain(botId);
  expect(() => api.preview({ ...data, status: 'active' })).toThrow('BOT_CONFIG_INVALID');
  expect(() => api.preview({ ...data, maxMode: 'FullAccess' })).toThrow('BOT_CONFIG_INVALID');
  expect(() => api.preview({ ...data, soul: `sk-${'x'.repeat(48)}` })).toThrow();
  const copy = api.import('two', 'copy', data);
  expect(copy.botId).not.toBe(botId);
  expect(copy).toMatchObject({
    status: 'paused',
    allowedProjectKeys: [],
    channelBindings: [],
    memoryEpoch: 0,
  });
});
