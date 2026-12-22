import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ExternalSessionRegistry } from '../src/host/external/registry.js';

describe('M0 · 外部代理会话归档持久化', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('setArchived 切换归档状态并按 includeArchived / onlyArchived 过滤列表', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-ext-arch-'));
    dirs.push(home);
    const registry = new ExternalSessionRegistry({ homeDir: home });
    const now = Date.now();
    registry.upsertRecord({
      id: 'ext-1',
      harnessId: 'codex',
      harnessName: 'Codex',
      transport: 'codex-app-server',
      workspaceRoot: path.join(home, 'repo'),
      projectRoot: path.join(home, 'repo'),
      configDigest: 'digest-1',
      title: '外部会话一',
      status: 'ended',
      resumable: false,
      createdAt: now - 1000,
      updatedAt: now,
    });

    expect(registry.listRecords()).toHaveLength(1);
    expect(registry.listRecords(undefined, { onlyArchived: true })).toHaveLength(0);

    const stale = registry.getRecord('ext-1')!;
    const archived = registry.setArchived('ext-1', true);
    expect(archived?.archived).toBe(true);
    expect(() => registry.upsertRecord({ ...stale, status: 'starting' }, true)).toThrow(/归档/);
    expect(() => registry.upsertRecord(stale)).toThrow(/归档/);
    expect(typeof archived?.archivedAt).toBe('number');
    expect(registry.listRecords()).toHaveLength(0);
    expect(registry.listRecords(undefined, { onlyArchived: true })).toHaveLength(1);
    expect(registry.listRecords(undefined, { includeArchived: true })).toHaveLength(1);

    const restored = registry.setArchived('ext-1', false);
    expect(restored?.archived).toBeUndefined();
    expect(registry.listRecords()).toHaveLength(1);
    expect(registry.listRecords(undefined, { onlyArchived: true })).toHaveLength(0);
  });
});
