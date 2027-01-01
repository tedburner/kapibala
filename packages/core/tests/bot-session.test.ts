import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { CrossProjectSessionCatalog } from '../src/context/catalog.js';
import { SessionManager } from '../src/context/session-manager.js';

it('Bot 会话不进入普通桶，两条 sidecar 重建路径都保留身份，普通会话不能伪造 Bot 头', async () => {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-bucket-'));
  try {
    const opts = { homeDirectory, workspaceRoot: homeDirectory, projectRootMode: 'exact' as const };
    const botId = 'bot_12345678-1234-1234-1234-123456789abc';
    const botMeta = {
      botId,
      role: 'task' as const,
      profileRevision: 1,
      memoryEpoch: 2,
      initiator: 'manual',
      assignee: botId,
      triggerId: 'trigger',
    };
    const manager = new SessionManager({ ...opts, botId });
    const session = await manager.create({ botMeta });
    await session.release();
    expect((await new SessionManager(opts).list()).total).toBe(0);
    expect(await new CrossProjectSessionCatalog({ homeDirectory }).scanSessions()).toHaveLength(0);
    fs.rmSync(session.metadataPath, { force: true });
    expect((await manager.list()).items[0]).toMatchObject({ schemaVersion: 3, botMeta });
    fs.rmSync(session.metadataPath, { force: true });
    const items = await new CrossProjectSessionCatalog({ homeDirectory, botId }).scanSessions();
    expect(items[0]).toMatchObject({ schemaVersion: 3, botMeta });
    await expect(new SessionManager(opts).create({ botMeta })).rejects.toThrow(
      'BOT_SESSION_MISMATCH',
    );
    await expect(manager.create()).rejects.toThrow('BOT_SESSION_MISMATCH');
  } finally {
    fs.rmSync(homeDirectory, { recursive: true, force: true });
  }
});
