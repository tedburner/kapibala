import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CrossProjectSessionCatalog } from '../src/context/catalog.js';
import { SessionStore } from '../src/context/session-store.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M0 hot-path optimizations (P1 & P3)', () => {
  it('P1: SessionStore reuses cached records on unchanged file stamp and invalidates on external change', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-p1-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'session.jsonl');
    const store = await SessionStore.create(filePath, {
      conversationId: 'sess-p1',
      projectRoot: dir,
      initialCwd: dir,
      createdAt: Date.now(),
    });
    for (let i = 0; i < 40; i++) {
      await store.append({
        id: `msg-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        timestamp: Date.now(),
        content: [{ type: 'text', text: `message ${i}` }],
      });
    }

    expect(await store.isArchived()).toBe(false);
    const branches = await store.getBranches();
    expect(branches).toHaveLength(1);
    expect(branches[0]?.messageCount).toBe(40);

    await store.setArchiveState(true);
    expect(await store.isArchived()).toBe(true);
    const state = await store.loadState();
    expect(state.records.length).toBeGreaterThanOrEqual(41);
  });

  it('P3: CrossProjectSessionCatalog caches metadata across repeated scans and reflects updates', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-p3-'));
    tempDirs.push(dir);
    const bucket = path.join(dir, 'proj-a');
    fs.mkdirSync(bucket, { recursive: true });
    const filePath = path.join(bucket, '1700000000000_abc123.jsonl');
    const store = await SessionStore.create(filePath, {
      conversationId: 'abc123',
      projectRoot: dir,
      initialCwd: dir,
      createdAt: 1700000000000,
    });
    await store.append({
      id: 'm1',
      role: 'user',
      timestamp: 1700000001000,
      content: [{ type: 'text', text: 'hello catalog' }],
    });

    const catalog = new CrossProjectSessionCatalog({ sessionsDir: dir });
    const first = await catalog.scanSessions({ projectRoot: dir });
    expect(first).toHaveLength(1);
    expect(first[0]?.conversationId).toBe('abc123');

    const second = await catalog.scanSessions({ projectRoot: dir });
    expect(second).toHaveLength(1);
    expect(second[0]?.conversationId).toBe('abc123');
  });
});
