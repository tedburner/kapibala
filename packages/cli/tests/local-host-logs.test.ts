import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { LocalClient } from '@kiturone/kapibala-host/client';
import { loadBuiltinSqlite } from '@kiturone/kapibala-host/host';
import { PROTOCOL_VERSION, SERVER_CAPABILITIES } from '@kiturone/kapibala-host/protocol';
import { createStdioTransport } from '@kiturone/kapibala-host/transport';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalHostServer } from '../src/local-host/server.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync.native(dir);
}

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn().catch(() => {});
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

async function createPair(options: { homeDir: string; capabilities: string[] }) {
  const c2s = new PassThrough();
  const s2c = new PassThrough();
  const clientTransport = createStdioTransport(s2c, c2s);
  const serverTransport = createStdioTransport(c2s, s2c);

  const server = new LocalHostServer({
    homeDir: options.homeDir,
    create: async () => {
      throw new Error('local session not used in logs protocol test');
    },
  });
  const serverAccept = server.accept(serverTransport);
  const client = await LocalClient.connect(clientTransport, {
    protocolVersion: PROTOCOL_VERSION,
    clientName: 'logs-test-client',
    capabilities: options.capabilities,
  }).catch(async (error) => {
    await clientTransport.close();
    await server.shutdown();
    await serverAccept.catch(() => {});
    throw error;
  });

  cleanups.push(async () => {
    await client.close();
    await server.shutdown();
    await serverAccept.catch(() => {});
  });

  return { client, server };
}

describe('Wire v2 logs capability & RPC endpoints', () => {
  it('只在本机 SQLite 可用时协商索引能力，禁用时仍允许其余全部能力', async () => {
    const homeDir = makeTempDir('kpbl-wire-capabilities-');
    const enabled = Boolean(loadBuiltinSqlite());
    const remaining = SERVER_CAPABILITIES.filter((c) => c !== 'sqlite_memory_index');
    const { server } = await createPair({ homeDir, capabilities: [...remaining] });
    expect(server.capabilities).toEqual(enabled ? SERVER_CAPABILITIES : remaining);
    const full = createPair({ homeDir, capabilities: [...SERVER_CAPABILITIES] });
    if (enabled) await expect(full).resolves.toHaveProperty('client');
    else await expect(full).rejects.toThrow('PROTOCOL_MISMATCH');
  });
  it('keeps PROTOCOL_VERSION = 2, exposes logs in SERVER_CAPABILITIES, and rejects logs/* when unnegotiated', async () => {
    expect(PROTOCOL_VERSION).toBe(2);
    expect(SERVER_CAPABILITIES).toContain('logs');

    const homeDir = makeTempDir('kpbl-wire-logs-gate-');
    const { client } = await createPair({
      homeDir,
      capabilities: ['sessions'],
    });

    const scope = { sessionId: 's', streamEpoch: 's', controlEpoch: 's' };
    for (const method of [
      'boards/list',
      'swarm/get',
      'lsp/diagnosticsGet',
      'memory/indexStats',
      'memory/indexRebuild',
    ] as const)
      await expect(client.call(method, scope)).rejects.toThrow(/PROTOCOL_MISMATCH/);
    await expect(
      client.call('session/setPermissionMode', { ...scope, permissionMode: 'plan' }),
    ).rejects.toThrow(/PROTOCOL_MISMATCH/);
    await expect(client.queryLogs({})).rejects.toThrow(/PROTOCOL_MISMATCH/);
    await expect(client.getLogStats()).rejects.toThrow(/PROTOCOL_MISMATCH/);
  });

  it('Bot 方法按连接协商，禁止伪造来源、漏出私有字段和跨能力写板', async () => {
    const homeDir = makeTempDir('kpbl-wire-bots-');
    const old = await createPair({ homeDir, capabilities: ['sessions'] });
    await expect(old.client.call('bots/list', {})).rejects.toThrow('CAPABILITY_REQUIRED');
    const { client } = await createPair({ homeDir, capabilities: ['bots'] });
    const draft = { slug: 'ci', name: 'CI', soul: 'review' };
    const p = await client.call('bots/create', { operationId: 'new', draft });
    expect(p).toMatchObject({ status: 'paused', profileRevision: 1 });
    const { botId } = p;
    expect(await client.call('bots/create', { operationId: 'new', draft })).toEqual(p);
    expect(await client.call('bots/list', {})).toEqual({
      items: [
        {
          botId,
          slug: 'ci',
          name: 'CI',
          profileRevision: 1,
          memoryEpoch: p.memoryEpoch,
          status: 'paused',
        },
      ],
      more: false,
    });
    expect(await client.call('bots/get', { botId })).toEqual(p);
    expect(await client.call('bots/export', { botId })).not.toHaveProperty('botId');
    await expect(
      client.call('bots/trigger', {
        botId,
        actor: 'owner',
        prompt: 'bad',
        action: 'home',
        operationId: 'fake',
      } as never),
    ).rejects.toThrow();
    await expect(
      client.call('boards/claim', {
        botId,
        projectKey: 'fake',
        cardId: 'fake',
        updatedAt: 1,
        operationId: 'claim',
      }),
    ).rejects.toThrow('CAPABILITY_REQUIRED');
    await expect(
      client.call('bots/inbox/acceptToBoard', {
        botId,
        itemId: 'i',
        boardId: 'b',
        contentDigest: 'd',
        action: 'draft',
        operationId: 'accept',
      }),
    ).rejects.toThrow('CAPABILITY_REQUIRED');
    expect(await client.call('bots/triggers/list', { botId })).toEqual({ items: [], more: false });
    expect(
      (
        await client.call('bots/setStatus', {
          botId,
          revision: 1,
          operationId: 'start',
          status: 'active',
        })
      ).status,
    ).toBe('active');
    await expect(
      client.call('bots/update', {
        botId,
        revision: 1,
        operationId: 'edit',
        patch: { name: 'new' },
      }),
    ).rejects.toThrow('BOT_REVISION_CONFLICT');
  });
  it('queries filtered logs and storage stats end-to-end via LocalClient helpers', async () => {
    const homeDir = makeTempDir('kpbl-wire-logs-e2e-');
    const { client, server } = await createPair({
      homeDir,
      capabilities: ['sessions', 'logs'],
    });

    await server.observability.logger.record({
      level: 'warn',
      domain: 'host.checkpoint',
      event: 'checkpoint.slow_disk_tripped',
      sessionId: 'sess-wire-1',
      fields: { probeMs: 5200, status: 'timeout_circuit_open' },
    });
    await server.observability.logger.recordAudit({
      level: 'info',
      domain: 'host.external',
      event: 'external.approval_decided',
      sessionId: 'sess-wire-1',
      fields: { harnessId: 'codex', decision: 'allow' },
    });

    const queried = await client.queryLogs({ minLevel: 'warn', domain: 'host.' });
    expect(queried.items).toHaveLength(1);
    expect(queried.items[0]).toMatchObject({
      domain: 'host.checkpoint',
      process: 'daemon',
      event: 'checkpoint.slow_disk_tripped',
      fields: { probeMs: 5200, status: 'timeout_circuit_open' },
    });

    const audits = await client.queryLogs({ channel: 'audit' });
    expect(audits.items).toHaveLength(1);
    expect(audits.items[0]?.event).toBe('external.approval_decided');

    const stats = await client.getLogStats();
    expect(stats.todayWarnCount).toBe(1);
    expect(stats.auditEventCount).toBe(1);
    expect(stats.logsBytes).toBeGreaterThan(0);
    expect(stats.auditBytes).toBeGreaterThan(0);
  });
});

it('仅协商真实可调用的分诊与纠偏能力，执行前校验控制权', async () => {
  const homeDir = makeTempDir('kpbl-queue-wire-');
  expect(SERVER_CAPABILITIES).not.toContain('embedded_cdp_browser');
  expect(SERVER_CAPABILITIES).not.toContain('auto_review_guard');
  const { client } = await createPair({
    homeDir,
    capabilities: ['sessions', 'gtd_inbox', 'queue_steer'],
  });
  expect(await client.call('gtd/statePatch', { sessionId: 's', viewedAt: 123 })).toEqual({
    entry: { viewedAt: 123 },
  });
  expect(await client.call('gtd/stateGet', {})).toEqual({
    version: 1,
    sessions: { s: { viewedAt: 123 } },
  });
  await expect(
    client.call('run/steer', {
      sessionId: 'missing',
      runId: 'r',
      messageId: 'm',
      streamEpoch: 'a',
      controlEpoch: 'b',
      input: 'hello',
    }),
  ).rejects.toThrow(/SESSION|NOT_FOUND/);
  const other = await createPair({ homeDir, capabilities: ['sessions'] });
  await expect(other.client.call('gtd/stateGet', {})).rejects.toThrow(/PROTOCOL_MISMATCH/);
});
