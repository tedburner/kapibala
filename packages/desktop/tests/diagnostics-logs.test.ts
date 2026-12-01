import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { type FunctionComponent, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopHost } from '../src/agent-host/desktop-host.js';

(globalThis as Record<string, unknown>).React = React;

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const settingsIndexPath = path.resolve(currentDir, '../src/renderer/surfaces/settings/index.ts');
const mainLoggerPath = path.resolve(currentDir, '../src/main/main-logger.ts');

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-desktop-diag-'));
  tempDirs.push(dir);
  return fs.realpathSync.native(dir);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M1.4 Desktop 3-Process Logging & Diagnostics Console', () => {
  it('supports main fallback JSONL logging, agent-host query/stats/bundle RPCs, and rate-limited sanitized renderer error reporting', async () => {
    const home = makeTempHome();
    const { appendMainFallbackLog } = (await import(mainLoggerPath)) as {
      appendMainFallbackLog: (
        homeDir: string,
        entry: {
          level: 'info' | 'warn' | 'error';
          event: string;
          fields?: Record<string, string | number | boolean | null>;
        },
      ) => void;
    };

    // 1. Main process fallback write when agent-host is down
    appendMainFallbackLog(home, {
      level: 'error',
      event: 'main.host_crashed',
      fields: { exitCode: 134, epoch: 1, status: 'crashed' },
    });

    const host = new DesktopHost(home, async () => {});
    try {
      // 2. Main process forwarded lifecycle event when connected
      await host.dispatch('diagnostics.recordMainEvent' as never, {
        level: 'info',
        event: 'main.epoch_connected',
        fields: { epoch: 2, status: 'connected' },
      });

      // 3. Renderer client error reporting with path/query stripping and <= 20/min rate limit
      for (let i = 0; i < 25; i++) {
        await host.dispatch('diagnostics.reportClientError' as never, {
          source: 'error-boundary',
          errorName: 'TypeError',
          surface: 'file:///Users/alice/secret/index.html?token=sk-12345',
          message: 'Cannot read property at C:\\Users\\Alice\\secret.tsx?apiKey=secret123',
          componentStack: '\n    at BrokenView (file:///Users/alice/App.tsx:12:4)',
        });
      }

      const logs = (await host.dispatch('diagnostics.queryLogs' as never, {
        limit: 100,
      })) as Array<{
        domain?: string;
        process?: string;
        event: string;
        fields: Record<string, unknown>;
      }>;

      const mainCrash = logs.find((item) => item.event === 'main.host_crashed');
      expect(mainCrash).toMatchObject({
        domain: 'desktop.main',
        process: 'main',
        fields: { exitCode: 134, epoch: 1 },
      });

      const mainConnected = logs.find((item) => item.event === 'main.epoch_connected');
      expect(mainConnected).toMatchObject({
        domain: 'desktop.main',
        process: 'main',
      });

      const rendererErrors = logs.filter((item) => item.domain === 'desktop.renderer');
      // Rate limited to at most 20 events per minute
      expect(rendererErrors.length).toBe(20);
      expect(rendererErrors[0]?.process).toBe('renderer');
      // Never leaks raw paths, tokens, or query strings
      expect(JSON.stringify(rendererErrors)).not.toMatch(/alice|sk-12345|secret123/i);

      const stats = (await host.dispatch('diagnostics.getLogStats' as never, {})) as {
        logsBytes: number;
        todayErrorCount: number;
      };
      expect(stats.logsBytes).toBeGreaterThan(0);
      expect(stats.todayErrorCount).toBeGreaterThanOrEqual(21);

      const bundle = (await host.dispatch('diagnostics.buildBundle' as never, {
        appVersion: '0.1.7-desktop',
        platform: 'win32',
        arch: 'x64',
      })) as {
        appVersion: string;
        recentIssues: unknown[];
      };
      expect(bundle.appVersion).toBe('0.1.7-desktop');
      expect(bundle.recentIssues.length).toBeGreaterThanOrEqual(21);
      expect(JSON.stringify(bundle)).not.toContain(home);
    } finally {
      await host.disconnect();
    }
  });

  it('renders SystemLogsSection inside DiagnosticsPage with filters, storage footer, and action buttons', async () => {
    const mod = (await import(settingsIndexPath)) as {
      DiagnosticsPage: FunctionComponent<Record<string, unknown>>;
      SystemLogsSection: FunctionComponent<Record<string, unknown>>;
    };
    expect(mod.SystemLogsSection).toBeDefined();

    const html = renderToStaticMarkup(
      createElement(mod.DiagnosticsPage, {
        active: false,
        initialLogs: [
          {
            schemaVersion: 1,
            timestamp: '2026-11-30T10:00:00.000Z',
            level: 'warn',
            channel: 'operation',
            domain: 'host.checkpoint',
            process: 'agent-host',
            event: 'checkpoint.slow_disk_tripped',
            sessionId: 'sess-ui-1',
            fields: { probeMs: 5100 },
          },
        ],
        initialLogStats: {
          logsBytes: 12_288,
          auditBytes: 4_096,
          logsFileCount: 2,
          auditFileCount: 1,
          todayWarnCount: 3,
          todayErrorCount: 1,
          auditEventCount: 8,
        },
      }),
    );

    expect(html).toContain('系统运行与安全审计日志');
    expect(html).toContain('checkpoint.slow_disk_tripped');
    expect(html).toContain('host.checkpoint');
    expect(html).toContain('打开日志目录');
    expect(html).toContain('导出脱敏诊断包');
  });

  it('I3: offline main-logger enforces SAFE_FIELDS allowlist and redacts GitHub/AWS tokens, generic POSIX, UNC, and tilde paths', async () => {
    const home = makeTempHome();
    const { buildDiagnosticBundleFromMainDisk } = (await import(mainLoggerPath)) as {
      buildDiagnosticBundleFromMainDisk: (
        homeDir: string,
        meta: { appVersion: string; platform: string; arch: string },
      ) => {
        recentIssues: Array<{ event: string; fields: Record<string, unknown> }>;
      };
    };

    const logsDir = path.join(home, '.kapibala', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const ghpToken = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'].join('_');
    const patToken = ['github_pat', '11ABCDEFG_0123456789abcdef'].join('_');
    const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const line = JSON.stringify({
      schemaVersion: 1,
      timestamp: new Date().toISOString(),
      level: 'error',
      channel: 'operation',
      domain: 'desktop.main',
      process: 'main',
      event: 'main.disk_probe',
      sessionId: 'sess-offline',
      fields: {
        status: ghpToken,
        errorCode: patToken,
        reason: awsKey,
        surface: '/workspace/secret/app.ts',
        source: '/app/config.json',
        mcpServer: '~/.ssh/id_rsa',
        branch: '\\\\corp-fs\\private\\share',
        caller: 'file://corp-host/share/secret.env',
        // 非白名单键必须被离线解析器直接剔除
        rawPrompt: 'TOP_SECRET_USER_PROMPT',
        apiKey: 'should-never-appear',
      },
    });
    fs.writeFileSync(
      path.join(logsDir, `operation-${new Date().toISOString().slice(0, 10)}-001.jsonl`),
      `${line}\n`,
      'utf8',
    );

    const bundle = buildDiagnosticBundleFromMainDisk(home, {
      appVersion: '0.1.7-desktop',
      platform: 'win32',
      arch: 'x64',
    });
    expect(bundle.recentIssues).toHaveLength(1);
    const entry = bundle.recentIssues[0]!;
    expect('rawPrompt' in entry.fields).toBe(false);
    expect('apiKey' in entry.fields).toBe(false);
    expect(entry.fields).toEqual({
      status: '[REDACTED]',
      errorCode: '[REDACTED]',
      reason: '[REDACTED]',
      surface: '[REDACTED]',
      source: '[REDACTED]',
      mcpServer: '[REDACTED]',
      branch: '[REDACTED]',
      caller: '[REDACTED]',
    });
    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain(ghpToken);
    expect(serialized).not.toContain(patToken);
    expect(serialized).not.toContain(awsKey);
    expect(serialized).not.toContain('TOP_SECRET_USER_PROMPT');
    expect(serialized).not.toContain('/workspace/secret/app.ts');
    expect(serialized).not.toContain('corp-fs');
    expect(serialized).not.toContain('id_rsa');
  });

  it('queryLogsFromMainDisk merges operation and audit channels independently when rotated operation shard outranks same-day audit shard', async () => {
    const home = makeTempHome();
    const { queryLogsFromMainDisk } = (await import(mainLoggerPath)) as {
      queryLogsFromMainDisk: (
        homeDir: string,
        filter?: { channel?: 'all' | 'operation' | 'audit'; limit?: number },
      ) => Array<{ channel: string; event: string; timestamp: string }>;
    };

    const logsDir = path.join(home, '.kapibala', 'logs');
    const auditDir = path.join(home, '.kapibala', 'audit');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(auditDir, { recursive: true });

    // Rotated operation shard -002 has 15 older events; same-day audit shard -001 has 2 newer audit events.
    const opLines: string[] = [];
    for (let i = 0; i < 15; i++) {
      opLines.push(
        JSON.stringify({
          schemaVersion: 1,
          timestamp: `2026-12-01T10:00:${String(i).padStart(2, '0')}.000Z`,
          level: 'info',
          channel: 'operation',
          domain: 'desktop.main',
          process: 'main',
          event: `op.event_${i}`,
          sessionId: 'sess-merge',
          fields: {},
        }),
      );
    }
    fs.writeFileSync(
      path.join(logsDir, 'operation-2026-12-01-002.jsonl'),
      `${opLines.join('\n')}\n`,
      'utf8',
    );

    const auditLines = [
      JSON.stringify({
        schemaVersion: 1,
        timestamp: '2026-12-01T10:05:00.000Z',
        level: 'warn',
        channel: 'audit',
        domain: 'core.permissions',
        process: 'agent-host',
        event: 'audit.rule_approved',
        sessionId: 'sess-merge',
        fields: {},
      }),
      JSON.stringify({
        schemaVersion: 1,
        timestamp: '2026-12-01T10:06:00.000Z',
        level: 'warn',
        channel: 'audit',
        domain: 'core.permissions',
        process: 'agent-host',
        event: 'audit.trust_confirmed',
        sessionId: 'sess-merge',
        fields: {},
      }),
    ];
    fs.writeFileSync(
      path.join(auditDir, 'audit-2026-12-01-001.jsonl'),
      `${auditLines.join('\n')}\n`,
      'utf8',
    );

    const merged = queryLogsFromMainDisk(home, { channel: 'all', limit: 5 });
    expect(merged).toHaveLength(5);
    expect(merged[0]?.event).toBe('audit.trust_confirmed');
    expect(merged[1]?.event).toBe('audit.rule_approved');
    expect(merged[2]?.event).toBe('op.event_14');
  });
});
