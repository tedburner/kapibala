import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HooksConfigService,
  HostObservabilityHub,
  PermissionsConfigService,
  inspectExternalSessionContext,
  loadSettings,
  trustProject,
} from '@kiturone/kapibala-host/internal';
import { toWireErrorCode } from '@kiturone/kapibala-host/protocol';
import { afterEach, describe, expect, it } from 'vitest';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.1.7 integration audit — Host security, limits & contract regressions', () => {
  it('rejects symlinked project .kapibala directory so project writes cannot escalate into ~/.kapibala', async () => {
    const homeDir = makeTempDir('kpbl-symlink-home-');
    const projectRoot = makeTempDir('kpbl-symlink-proj-');
    const globalKapibala = path.join(homeDir, '.kapibala');
    fs.mkdirSync(globalKapibala, { recursive: true });
    trustProject(loadSettings({ homeDir }).settings, projectRoot, { homeDir });

    const projDotDir = path.join(projectRoot, '.kapibala');
    try {
      fs.symlinkSync(globalKapibala, projDotDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // 环境不支持创建目录符号链接时跳过该用例
      return;
    }

    const svc = new PermissionsConfigService({ homeDir, projectRoot });
    await expect(
      svc.upsertRule('project', {
        action: 'run_command',
        resource: 'pnpm test*',
        effect: 'allow',
        maxClass: 'workspace-write',
      }),
    ).rejects.toThrow(/PROJECT_CONFIG_SYMLINK_REJECTED/);
    expect(fs.existsSync(path.join(globalKapibala, 'permissions.json'))).toBe(false);
    expect(svc.getSnapshot().projectStatus.exists).toBe(false);
  });

  it('skips oversized (>1 MiB) untrusted project config files without OOM or throwing', () => {
    const homeDir = makeTempDir('kpbl-bigcfg-home-');
    const projectRoot = makeTempDir('kpbl-bigcfg-proj-');
    const dotDir = path.join(projectRoot, '.kapibala');
    fs.mkdirSync(dotDir, { recursive: true });
    fs.writeFileSync(path.join(dotDir, 'permissions.json'), ' '.repeat(1_200_000), 'utf8');
    fs.writeFileSync(path.join(dotDir, 'hooks.json'), ' '.repeat(1_200_000), 'utf8');

    const permSvc = new PermissionsConfigService({ homeDir, projectRoot });
    expect(permSvc.getSnapshot().projectStatus.exists).toBe(false);

    const hookSvc = new HooksConfigService({ homeDir, projectRoot });
    expect(hookSvc.getSnapshot().projectStatus.exists).toBe(false);
  });

  it('does not let an inactive project hook shadow a same-id global hook on default scope toggle', async () => {
    const homeDir = makeTempDir('kpbl-hook-shadow-home-');
    const projectRoot = makeTempDir('kpbl-hook-shadow-proj-');
    fs.mkdirSync(path.join(homeDir, '.kapibala'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, '.kapibala'), { recursive: true });

    fs.writeFileSync(
      path.join(homeDir, '.kapibala', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: { PreToolUse: [{ id: 'shared-guard', command: 'echo global' }] },
      }),
    );
    fs.writeFileSync(
      path.join(projectRoot, '.kapibala', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: { PreToolUse: [{ id: 'shared-guard', command: 'echo project' }] },
      }),
    );

    const svc = new HooksConfigService({ homeDir, projectRoot });
    const updated = await svc.setHookEnabled('shared-guard', false);
    expect(updated.globalHooks.find((h) => h.id === 'shared-guard')?.enabled).toBe(false);
  });

  it('maps new permissions/hooks/trust-digests domain errors to stable Wire error codes', () => {
    expect(toWireErrorCode(new Error('TRUST_DIGESTS_BUSY: locked'))).toBe('SESSION_BUSY');
    expect(toWireErrorCode(new Error('PROJECT_CONFIG_SYMLINK_REJECTED: symlink'))).toBe(
      'INVALID_PARAMS',
    );
    expect(toWireErrorCode(new Error('PROJECT_PERMISSIONS_NOT_FOUND: missing'))).toBe(
      'INVALID_PARAMS',
    );
    expect(toWireErrorCode(new Error('HOOK_ID_REQUIRED: empty'))).toBe('INVALID_PARAMS');
    expect(toWireErrorCode(new Error('Invalid permission rule (empty resource)'))).toBe(
      'INVALID_PARAMS',
    );
  });

  it('estimates non-zero toolResults tokens for external tool blocks using block.tool.result', () => {
    const inspection = inspectExternalSessionContext({
      sessionId: 'ext-1',
      harnessName: 'Codex',
      modelLabel: 'gpt-5',
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          state: 'completed',
          persisted: true,
          blocks: [
            {
              id: 'b1',
              kind: 'tool',
              state: 'completed',
              revision: 1,
              text: '',
              tool: {
                callId: 'c1',
                name: 'read_file',
                displayName: 'Read',
                invocation: 'Read a.ts',
                input: 'a.ts',
                status: 'succeeded',
                result: 'export const answer = 42;\n'.repeat(20),
                durationMs: 12,
              },
            },
          ],
        },
      ],
    });
    const toolCat = inspection.categories.find((c) => c.key === 'toolResults');
    expect(toolCat?.tokens).toBeGreaterThan(0);
  });

  it('caps diagnostic bundle payload strictly below 1 MiB RPC frame limit under heavy log volume', async () => {
    const homeDir = makeTempDir('kpbl-diag-cap-');
    const hub = new HostObservabilityHub({ homeDir, process: 'agent-host' });
    const logger = hub.forDomain('host.permission', 'sess-1');
    for (let i = 0; i < 200; i++) {
      await logger.record({
        level: 'warn',
        domain: 'host.permission',
        event: 'permission.test_warn',
        sessionId: 'sess-1',
        fields: {
          reason: `warn_payload_${i}_${'x'.repeat(180)}`,
          toolName: 'run_command',
          ruleId: `rule_${i}`,
        },
      });
    }
    const bundle = await hub.buildDiagnosticBundle({
      appVersion: '0.1.7',
      platform: process.platform,
      arch: process.arch,
    });
    const serializedBytes = Buffer.byteLength(JSON.stringify(bundle), 'utf8');
    expect(serializedBytes).toBeLessThan(800 * 1024);
    expect(bundle.recentIssues.length).toBeGreaterThan(0);
  });
});
