import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const directories = vi.hoisted(() => ({ operation: '', audit: '' }));
vi.mock('@kiturone/kapibala', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kiturone/kapibala')>()),
  createDefaultLogSinks: () => ({
    operationSink: { directory: directories.operation },
    auditSink: { directory: directories.audit },
  }),
}));

import type { CommandContext } from '../src/commands/dispatcher.js';
import { logsCommand } from '../src/commands/logs.js';

describe('/logs', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it('shows recent operation and audit events without reading conversation history', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-logs-command-'));
    roots.push(root);
    directories.operation = path.join(root, 'logs');
    directories.audit = path.join(root, 'audit');
    fs.mkdirSync(directories.operation);
    fs.mkdirSync(directories.audit);
    const event = (timestamp: string, channel: string, name: string) =>
      JSON.stringify({
        timestamp,
        channel,
        level: 'info',
        event: name,
        fields: { status: 'completed' },
      });
    fs.writeFileSync(
      path.join(directories.operation, 'operation-2026-09-26-001.jsonl'),
      `${event('2026-09-26T00:00:00.000Z', 'operation', 'run.started')}\n`,
    );
    fs.writeFileSync(
      path.join(directories.audit, 'audit-2026-09-26-001.jsonl'),
      `${event('2026-09-26T00:00:01.000Z', 'audit', 'tool.finished')}\n`,
    );
    const printed: string[] = [];
    const original = console.log;
    console.log = (line: string) => printed.push(line);
    try {
      logsCommand(['2'], {} as CommandContext);
      expect(printed).toHaveLength(2);
      expect(printed[0]).toContain('run.started');
      expect(printed[1]).toContain('tool.finished');
    } finally {
      console.log = original;
    }
  });

  it('supports --level, --domain, --session, --audit filters, 1..200 clamping, and [process] [domain] output tags', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-logs-command-filters-'));
    roots.push(root);
    directories.operation = path.join(root, 'logs');
    directories.audit = path.join(root, 'audit');
    fs.mkdirSync(directories.operation);
    fs.mkdirSync(directories.audit);

    fs.writeFileSync(
      path.join(directories.operation, 'operation-2026-11-30-001.jsonl'),
      `${[
        JSON.stringify({
          schemaVersion: 1,
          timestamp: '2026-11-30T10:00:00.000Z',
          channel: 'operation',
          level: 'info',
          domain: 'core.session',
          process: 'cli',
          event: 'session.started',
          sessionId: 'sess-alpha',
          fields: { mode: 'Approval' },
        }),
        JSON.stringify({
          schemaVersion: 1,
          timestamp: '2026-11-30T10:00:02.000Z',
          channel: 'operation',
          level: 'warn',
          domain: 'host.checkpoint',
          process: 'agent-host',
          event: 'checkpoint.slow_disk_tripped',
          sessionId: 'sess-beta',
          fields: { probeMs: 5300 },
        }),
      ].join('\n')}\n`,
    );
    fs.writeFileSync(
      path.join(directories.audit, 'audit-2026-11-30-001.jsonl'),
      `${JSON.stringify({
        schemaVersion: 1,
        timestamp: '2026-11-30T10:00:03.000Z',
        channel: 'audit',
        level: 'info',
        domain: 'host.mcp',
        process: 'cli',
        event: 'mcp.approval_decided',
        sessionId: 'sess-alpha',
        fields: { mcpServer: 'github', decision: 'allow' },
      })}\n`,
    );

    const runCapture = (cmdArgs: string[]): string[] => {
      const lines: string[] = [];
      const original = console.log;
      console.log = (line: string) => lines.push(line);
      try {
        logsCommand(cmdArgs, {} as CommandContext);
      } finally {
        console.log = original;
      }
      return lines;
    };

    const warnLines = runCapture(['--level', 'warn']);
    expect(warnLines).toHaveLength(1);
    expect(warnLines[0]).toContain('[agent-host]');
    expect(warnLines[0]).toContain('[host.checkpoint]');
    expect(warnLines[0]).toContain('checkpoint.slow_disk_tripped');

    const auditLines = runCapture(['--audit', '--domain', 'host.mcp', '--session', 'sess-alpha']);
    expect(auditLines).toHaveLength(1);
    expect(auditLines[0]).toContain('[cli]');
    expect(auditLines[0]).toContain('[host.mcp]');
    expect(auditLines[0]).toContain('mcp.approval_decided');

    // Count > 200 clamps cleanly to 200 without throwing
    const clamped = runCapture(['500']);
    expect(clamped).toHaveLength(3);
  });
});
