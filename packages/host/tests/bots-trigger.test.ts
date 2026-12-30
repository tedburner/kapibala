import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BotProfiles } from '../src/host/bots/profiles.js';
import { BotStore } from '../src/host/bots/store.js';
import { BotTriggerRouter } from '../src/host/bots/trigger-router.js';
const dirs: string[] = [];
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-queue-'));
  dirs.push(dir);
  const store = new BotStore(dir);
  const api = new BotProfiles(store, () => true);
  const { botId } = api.create('init', {
    slug: 'bot',
    name: 'demo',
    soul: 'review',
    allowedProjectKeys: ['example'],
  });
  api.setStatus('start', botId, 1, 'active');
  let allowed = true;
  const router = () => new BotTriggerRouter(new BotStore(dir), () => allowed);
  const input = {
    botId,
    targetProjectKey: 'example',
    prompt: 'private message',
    source: { kind: 'manual', surface: 'cli', actor: 'owner', operationId: 'msg1', action: 'task' },
  } as const;
  return {
    router,
    api,
    store,
    botId,
    input,
    revoke: () => {
      allowed = false;
    },
  };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
it('同意图跨实例重试返回原回执，重放前须重新授权，私有消息不写触发日志', () => {
  const { router, input, store, botId, revoke } = setup();
  const first = router().admit(input);
  expect(router().admit(input)).toEqual(first);
  expect(() => router().admit({ ...input, prompt: 'changed' })).toThrow('OPERATION_CONFLICT');
  expect(store.read(`${botId}/triggers.jsonl`)).not.toContain('private message');
  revoke();
  expect(() => router().admit(input)).toThrow('BOT_ACCESS_DENIED');
  expect(router().take(botId)).toBeUndefined();
  expect(router().list(botId)[0]?.status).toBe('cancelled');
});
it('跨实例取消排队和运行任务，取消后迟到的成功结果不能发布或提前释放槽位', () => {
  const { router, input, botId } = setup();
  const owner = router();
  const first = owner.admit(input);
  const run = owner.take(botId)!;
  const queued = owner.admit({ ...input, source: { ...input.source, operationId: 'two' } });
  expect(router().cancel('cancel-queue', botId, queued.triggerId).status).toBe('cancelled');
  expect(owner.take(botId)).toBeUndefined();
  const cancelling = router().cancel('cancel-running', botId, first.triggerId);
  expect(cancelling.cancelRequested).toBe(true);
  expect(cancelling.status).toBe('running');
  let published = false;
  const done = owner.finish(botId, first.triggerId, run.runId, 'succeeded', undefined, () => {
    published = true;
  });
  expect(published).toBe(false);
  expect(done.status).toBe('cancelled');
  expect(router().cancel('cancel-running', botId, first.triggerId)).toEqual(done);
});
it('重复定时节拍忽略临时 runId，领取不可重复，结算校验运行身份', () => {
  const { router, input, botId } = setup();
  const source = {
    kind: 'cron',
    scheduledFireTime: 123,
    taskId: 'daily',
    runId: 'temp',
    readOnlyPatrol: true,
  } as const;
  const receipt = router().admit({ ...input, source });
  expect(router().admit({ ...input, source: { ...source, runId: 'retry' } })).toEqual(receipt);
  const run = router().take(botId)!;
  expect(run.envelope.prompt).toBe(input.prompt);
  expect(router().take(botId)).toBeUndefined();
  expect(() => router().finish(botId, receipt.triggerId, 'wrong', 'succeeded')).toThrow(
    'BOT_RUN_STALE',
  );
  router().finish(botId, receipt.triggerId, run.runId, 'succeeded');
  expect(router().admit({ ...input, source }).status).toBe('succeeded');
});
