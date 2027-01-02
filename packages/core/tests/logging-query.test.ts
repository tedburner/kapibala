import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LOG_DOMAINS,
  type LogEvent,
  StructuredLogger,
  createDefaultLogSinks,
  digestLogPath,
  getLogStats,
  projectSafeFields,
  queryLogEvents,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempKapibalaDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kapibala-log-query-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M1.1 Core logging domains, SAFE_FIELDS & query engine', () => {
  it('exposes complete LOG_DOMAINS registry covering core, host and desktop domains', () => {
    expect(LOG_DOMAINS).toEqual([
      'core.session',
      'core.model',
      'core.tool',
      'core.context',
      'core.skill',
      'core.agent',
      'core.media',
      'core.net',
      'core.process',
      'core.sandbox',
      'host.external',
      'host.worktree',
      'host.checkpoint',
      'host.watch',
      'host.mcp',
      'host.mcp-oauth',
      'host.automation',
      'host.plugin',
      'host.permission',
      'host.hook',
      'host.terminal',
      'host.memory',
      'host.insights',
      'host.lsp',
      'host.acp-server',
      'host.remote',
      'host.collaboration',
      'host.privacy',
      'host.pool',
      'host.catalog',
      'host.channel',
      'host.github',
      'host.gtd',
      'host.security',
      'host.browser',
      'host.boards',
      'host.bots',
      'host.bots.trigger',
      'host.teams',
      'host.teams.chat',
      'host.swarm',
      'host.memory.index',
      'desktop.main',
      'desktop.host',
      'desktop.renderer',
      'desktop.browser',
      'desktop.boards',
    ]);
  });

  it('projects v0.1.4-v0.1.7 safe scalar/digest fields while redacting secrets, multiline text, and raw absolute paths', () => {
    const projected = projectSafeFields({
      harnessId: 'claude-code',
      driverKind: 'acp',
      worktreeId: 'wt-01',
      branch: 'feat/observability',
      checkpointOrdinal: 3,
      watchId: 'watch-1',
      watchKind: 'process_exit',
      mcpServer: 'filesystem',
      ruleId: 'rule-1',
      ruleScope: 'project',
      maxClass: 'safe-read',
      hookEvent: 'PreToolUse',
      hookSource: 'project',
      handleId: 'proc_a1b2c3d4',
      blobSha256: '0123456789abcdef',
      mediaType: 'image/png',
      byteLength: 4096,
      cachedPromptTokens: 1200,
      cacheCreationTokens: 300,
      costMicros: 450,
      currency: 'USD',
      throughputTokPerSec: 48.5,
      redirectCount: 1,
      hostDigest: digestLogPath('https://example.com'),
      pathDigest: digestLogPath('/Users/alice/secret/file.ts'),
      cwdDigest: digestLogPath('C:\\Users\\Alice\\repo'),
      exitCode: 0,
      signal: 'SIGTERM',
      epoch: 2,
      pid: 12345,
      unknownPrivateField: 'must-be-dropped',
    });

    expect(projected).toMatchObject({
      harnessId: 'claude-code',
      driverKind: 'acp',
      worktreeId: 'wt-01',
      branch: 'feat/observability',
      checkpointOrdinal: 3,
      watchId: 'watch-1',
      watchKind: 'process_exit',
      mcpServer: 'filesystem',
      ruleId: 'rule-1',
      ruleScope: 'project',
      maxClass: 'safe-read',
      hookEvent: 'PreToolUse',
      hookSource: 'project',
      handleId: 'proc_a1b2c3d4',
      blobSha256: '0123456789abcdef',
      mediaType: 'image/png',
      byteLength: 4096,
      cachedPromptTokens: 1200,
      cacheCreationTokens: 300,
      costMicros: 450,
      currency: 'USD',
      throughputTokPerSec: 48.5,
      redirectCount: 1,
      exitCode: 0,
      signal: 'SIGTERM',
      epoch: 2,
      pid: 12345,
    });
    expect(projected.pathDigest).toMatch(/^[0-9a-f]{12}$/);
    expect('unknownPrivateField' in projected).toBe(false);

    // Raw absolute paths, multiline values, and credentials in whitelisted fields must be redacted
    const ghpToken = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'].join('_');
    const patToken = ['github_pat', '11ABCDEFG_0123456789abcdef'].join('_');
    const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const redacted = projectSafeFields({
      source: '/Users/alice/.ssh/id_rsa',
      branch: 'C:\\Users\\Thor\\secret\\repo',
      mcpServer: '\\\\corp-fs\\private\\share',
      harnessId: 'line1\nline2',
      ruleId: 'sk-test-1234567890abcdef',
      status: 'token=my-super-secret-value',
      toolName: ghpToken,
      server: patToken,
      modelId: awsKey,
    });
    expect(redacted).toEqual({
      source: '[redacted]',
      branch: '[redacted]',
      mcpServer: '[redacted]',
      harnessId: '[redacted]',
      ruleId: '[redacted]',
      status: '[redacted]',
      toolName: '[redacted]',
      server: '[redacted]',
      modelId: '[redacted]',
    });
  });

  it('I3: strips CR/LF injection from top-level event and sessionId in StructuredLogger', async () => {
    const captured: LogEvent[] = [];
    const logger = new StructuredLogger({
      operationSink: {
        write: async (event) => {
          captured.push(event);
        },
      },
      auditSink: {
        write: async (event) => {
          captured.push(event);
        },
      },
    });

    await logger.record({
      level: 'info',
      domain: 'core.session',
      event: 'session.started\r\n{"fake":"injected"}',
      sessionId: 'sess-1\nfake-line',
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.event).not.toMatch(/[\r\n]/);
    expect(captured[0]?.sessionId).not.toMatch(/[\r\n]/);
  });

  it('attaches default process and optional domain in StructuredLogger', async () => {
    const captured: LogEvent[] = [];
    const logger = new StructuredLogger({
      process: 'agent-host',
      operationSink: {
        write: async (event) => {
          captured.push(event);
        },
      },
      auditSink: {
        write: async (event) => {
          captured.push(event);
        },
      },
    });

    await logger.record({
      level: 'info',
      domain: 'host.worktree',
      event: 'worktree.created',
      sessionId: 'sess-1',
      fields: { worktreeId: 'wt-1', branch: 'v0.1.7' },
    });
    await logger.record({
      level: 'warn',
      domain: 'desktop.renderer',
      process: 'renderer',
      event: 'renderer.unhandled_error',
      sessionId: 'desktop',
      fields: { status: 'caught' },
    });

    expect(captured[0]).toMatchObject({
      domain: 'host.worktree',
      process: 'agent-host',
      event: 'worktree.created',
    });
    expect(captured[1]).toMatchObject({
      domain: 'desktop.renderer',
      process: 'renderer',
      event: 'renderer.unhandled_error',
    });
  });

  it('queries shards in reverse order, tolerates legacy/corrupt lines, filters multi-dimensionally, and computes stats', async () => {
    const root = createTempKapibalaDir();
    const logsDir = path.join(root, 'logs');
    const auditDir = path.join(root, 'audit');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(auditDir, { recursive: true });

    // 从同一时刻推导相邻 UTC 日期，避免固定旧分片被默认 30 天保留策略清理。
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
    // Older shard with legacy schemaVersion: 1 event without domain/process
    const legacyEvent: LogEvent = {
      schemaVersion: 1,
      timestamp: `${yesterday}T10:00:00.000Z`,
      level: 'info',
      channel: 'operation',
      event: 'session.started',
      sessionId: 'sess-legacy',
      fields: { mode: 'Approval' },
    };
    fs.writeFileSync(
      path.join(logsDir, `operation-${yesterday}-001.jsonl`),
      `${JSON.stringify(legacyEvent)}\n`,
      'utf8',
    );

    const { operationSink, auditSink } = createDefaultLogSinks(root);
    await operationSink.write({
      schemaVersion: 1,
      timestamp: `${today}T08:00:00.000Z`,
      level: 'warn',
      channel: 'operation',
      domain: 'host.checkpoint',
      process: 'agent-host',
      event: 'checkpoint.slow_disk_tripped',
      sessionId: 'sess-a',
      conversationId: 'conv-a',
      fields: { durationMs: 5400, status: 'degraded' },
    });
    await operationSink.write({
      schemaVersion: 1,
      timestamp: `${today}T08:01:00.000Z`,
      level: 'error',
      channel: 'operation',
      domain: 'host.mcp',
      process: 'agent-host',
      event: 'mcp.transport_failed',
      sessionId: 'sess-b',
      fields: { mcpServer: 'github', errorCode: 'ECONNRESET' },
    });
    // Append a truncated crash tail line to today's operation shard
    const todayOpShard = path.join(logsDir, `operation-${today}-001.jsonl`);
    fs.appendFileSync(todayOpShard, '{"schemaVersion":1,"truncated":', 'utf8');

    await auditSink.write({
      schemaVersion: 1,
      timestamp: `${today}T08:02:00.000Z`,
      level: 'info',
      channel: 'audit',
      domain: 'host.external',
      process: 'agent-host',
      event: 'external.approval_decided',
      sessionId: 'sess-a',
      conversationId: 'conv-a',
      fields: { harnessId: 'codex', decision: 'allow' },
    });

    // 1. Default query returns newest-first across both channels and skips corrupt tail
    const all = await queryLogEvents(root);
    expect(all.map((e) => e.event)).toEqual([
      'external.approval_decided',
      'mcp.transport_failed',
      'checkpoint.slow_disk_tripped',
      'session.started',
    ]);

    // 2. Filter by channel
    const auditOnly = await queryLogEvents(root, { channel: 'audit' });
    expect(auditOnly.map((e) => e.event)).toEqual(['external.approval_decided']);

    // 3. Filter by minLevel
    const warnUp = await queryLogEvents(root, { minLevel: 'warn' });
    expect(warnUp.map((e) => e.event)).toEqual([
      'mcp.transport_failed',
      'checkpoint.slow_disk_tripped',
    ]);

    // 4. Filter by domain prefix
    const hostMcp = await queryLogEvents(root, { domain: 'host.mcp' });
    expect(hostMcp.map((e) => e.event)).toEqual(['mcp.transport_failed']);
    const allHost = await queryLogEvents(root, { domain: 'host.' });
    expect(allHost).toHaveLength(3);

    // 5. Filter by sessionId (matches sessionId or conversationId)
    const byConv = await queryLogEvents(root, { sessionId: 'conv-a' });
    expect(byConv.map((e) => e.event)).toEqual([
      'external.approval_decided',
      'checkpoint.slow_disk_tripped',
    ]);

    // 6. Filter by keyword (matches event name or field value)
    const keywordMatch = await queryLogEvents(root, { keyword: 'github' });
    expect(keywordMatch.map((e) => e.event)).toEqual(['mcp.transport_failed']);

    // 7. Clamp limit 1..200
    const limited = await queryLogEvents(root, { limit: 1 });
    expect(limited).toHaveLength(1);
    expect(limited[0]?.event).toBe('external.approval_decided');

    // 8. Storage stats
    const stats = await getLogStats(root);
    expect(stats.logsFileCount).toBe(2);
    expect(stats.auditFileCount).toBe(1);
    expect(stats.logsBytes).toBeGreaterThan(0);
    expect(stats.auditBytes).toBeGreaterThan(0);
    expect(stats.todayWarnCount).toBe(1);
    expect(stats.todayErrorCount).toBe(1);
    expect(stats.auditEventCount).toBe(1);
  });
});
