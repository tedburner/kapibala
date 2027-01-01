import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { BotInbox } from '../src/host/bots/inbox.js';
import { BotProfiles } from '../src/host/bots/profiles.js';
import { BotStore } from '../src/host/bots/store.js';
it('巡检按稳定问题去重、冷却、变更重入和单次限额', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-inbox-'));
  try {
    const store = new BotStore(dir);
    const profiles = new BotProfiles(store, () => true);
    const projectKey = 'a'.repeat(64);
    const { botId } = profiles.create('create', {
      name: 'CI',
      slug: 'ci',
      soul: 'CI',
      allowedProjectKeys: [projectKey],
    });
    profiles.setStatus('start', botId, 1, 'active');
    const inbox = new BotInbox(store, () => true);
    const send = (summary = 'summary', run = 'one') =>
      store.transact((tx) =>
        inbox.submit(
          tx,
          { botId, projectKey, sourceSessionId: 'session', sourceRunId: run, taskId: 'ci' },
          { stableIssueId: 'issue', title: 'CI', summary },
        ),
      );
    const a = send();
    expect(send().observationCount).toBe(2);
    const b = send('changed');
    expect(b.itemId).toBe(a.itemId);
    expect(() => inbox.dismiss('old', botId, a.itemId, a.contentDigest)).toThrow('BOT_INBOX_STALE');
    inbox.dismiss('dismiss', botId, a.itemId, b.contentDigest);
    expect(send('changed').status).toBe('dismissed');
    expect(send('new').itemId).not.toBe(a.itemId);
    expect(() => send()).toThrow('BOT_PATROL_LIMIT');
    expect(inbox.list(botId)).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
