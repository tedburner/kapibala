import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EventLogger } from '@kiturone/kapibala';
import {
  HooksConfigService,
  PermissionsConfigService,
  inspectExternalSessionContext,
  loadSettings,
  trustProject,
} from '@kiturone/kapibala-host/internal';
import { afterEach, describe, expect, it } from 'vitest';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.1.7 pre-release Host regression fixes', () => {
  it('blocks permissions and hooks config mutations when audit write fails (fail-closed)', async () => {
    const homeDir = makeTempDir('kpbl-audit-fail-home-');
    const projectRoot = makeTempDir('kpbl-audit-fail-proj-');
    trustProject(loadSettings({ homeDir }).settings, projectRoot, { homeDir });

    const failingLogger: EventLogger = {
      record: async () => {},
      recordAudit: async () => {
        throw new Error('AUDIT_DISK_FULL');
      },
    };

    const permSvc = new PermissionsConfigService({
      homeDir,
      projectRoot,
      eventLogger: failingLogger,
    });
    await expect(
      permSvc.upsertRule('global', {
        action: 'write_file',
        resource: 'src/**',
        effect: 'allow',
        maxClass: 'workspace-write',
      }),
    ).rejects.toThrow('AUDIT_DISK_FULL');
    expect(permSvc.getSnapshot().globalRules).toHaveLength(0);

    // Prepare project hooks file and verify approveProject fails closed when audit fails
    const hooksDir = path.join(projectRoot, '.kapibala');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(
      path.join(hooksDir, 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          PreToolUse: [{ id: 'h1', command: 'echo ok' }],
        },
      }),
      'utf8',
    );
    const hooksSvc = new HooksConfigService({
      homeDir,
      projectRoot,
      eventLogger: failingLogger,
    });
    await expect(hooksSvc.approveProject()).rejects.toThrow('AUDIT_DISK_FULL');
    expect(hooksSvc.getSnapshot().projectStatus.approved).toBe(false);
  });

  it('caps external session context inspection payload safely below 1 MiB IPC frame limit', () => {
    const messages = Array.from({ length: 400 }, (_, i) => ({
      id: `m-${i}`,
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      state: 'completed' as const,
      persisted: true,
      blocks: [
        {
          id: `b-text-${i}`,
          kind: 'text' as const,
          state: 'completed' as const,
          revision: 1,
          text: `第 ${i} 轮中文长上下文内容，用于验证外部代理长会话上下文看板不会超出 IPC 帧上限。`.repeat(
            12,
          ),
        },
        {
          id: `b-tool-${i}`,
          kind: 'tool' as const,
          state: 'completed' as const,
          revision: 1,
          text: '',
          tool: {
            callId: `call-${i}`,
            name: 'read_file',
            displayName: '读取文件',
            invocation: 'read_file',
            input: '{}',
            status: 'succeeded' as const,
            result: `文件内容片段 ${i}：`.repeat(40),
            durationMs: 12,
          },
        },
      ],
      usage: { promptTokens: 1000 + i * 10, completionTokens: 200, totalTokens: 1200 + i * 10 },
    }));

    const inspection = inspectExternalSessionContext({
      sessionId: 'ext-long-1',
      harnessName: 'Claude Code',
      messages,
    });
    const byteLength = Buffer.byteLength(JSON.stringify(inspection), 'utf8');
    expect(byteLength).toBeLessThan(900_000);
    expect(inspection.browserItems.length).toBeLessThanOrEqual(400);
    expect(inspection.turnTrends.length).toBeLessThanOrEqual(200);
  });
});
