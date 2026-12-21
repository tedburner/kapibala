import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ApprovalChannel } from '@kiturone/kapibala';
import type { ManagedHostSession, ManagedSessionOptions } from '@kiturone/kapibala-host/host';
import { createPresentation } from '@kiturone/kapibala-host/view-model';
import * as React from 'react';
import { type FunctionComponent, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DesktopHost } from '../src/agent-host/desktop-host.js';
import { projectNativeApproval } from '../src/renderer/adapters/approval-projection.js';
import { type Notification, NotificationSchema, type Output } from '../src/shared/contracts.js';

let ApprovalDeck: FunctionComponent<Record<string, unknown>>;
let PermissionRulesSection: FunctionComponent<Record<string, unknown>>;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).React = React;
  const approvalEntry: string = '../src/renderer/surfaces/composer/ApprovalDeck.js';
  const rulesEntry: string = '../src/renderer/surfaces/settings/PermissionRulesSection.js';
  const approvalMod = (await import(approvalEntry)) as {
    ApprovalDeck: FunctionComponent<Record<string, unknown>>;
  };
  const rulesMod = (await import(rulesEntry)) as {
    PermissionRulesSection: FunctionComponent<Record<string, unknown>>;
  };
  ApprovalDeck = approvalMod.ApprovalDeck;
  PermissionRulesSection = rulesMod.PermissionRulesSection;
});

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync.native(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M5.3 Desktop permissions IPC, ApprovalDeck & PermissionRulesSection', () => {
  it('handles permissions.list/upsert/remove/approveProject in DesktopHost with project trust & maxClass gates', async () => {
    const homeDir = makeTempDir('kpbl-desk-m5-home-');
    const projectDir = makeTempDir('kpbl-desk-m5-proj-');
    const host = new DesktopHost(homeDir, async () => {});

    try {
      const ws = (await host.dispatch('workspace.pick', {}, projectDir)) as {
        id: string;
        trustToken: string;
      };

      // Seed project permissions.json (1 valid + 1 high-risk network allow)
      fs.mkdirSync(path.join(projectDir, '.kapibala'), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, '.kapibala', 'permissions.json'),
        JSON.stringify({
          version: 1,
          rules: [
            {
              id: 'proj_test',
              action: 'run_command',
              resource: 'pnpm test*',
              effect: 'allow',
              maxClass: 'workspace-write',
            },
            {
              id: 'proj_unsafe',
              action: 'web_fetch',
              resource: 'https://example.com/*',
              effect: 'allow',
              maxClass: 'network',
            },
          ],
        }),
        'utf8',
      );

      // Untrusted project: pending banner data visible, active projectRules empty, approve rejected
      const untrustedSnap = (await host.dispatch('permissions.list', { workspaceId: ws.id })) as {
        projectRules: unknown[];
        projectStatus: {
          exists: boolean;
          trusted: boolean;
          approved: boolean;
          currentSha256?: string;
          strippedHighRiskCount: number;
        };
      };
      expect(untrustedSnap.projectStatus.exists).toBe(true);
      expect(untrustedSnap.projectStatus.trusted).toBe(false);
      expect(untrustedSnap.projectStatus.approved).toBe(false);
      expect(untrustedSnap.projectStatus.strippedHighRiskCount).toBe(1);
      expect(untrustedSnap.projectRules).toHaveLength(0);
      await expect(
        host.dispatch('permissions.approveProject', {
          workspaceId: ws.id,
          sha256: untrustedSnap.projectStatus.currentSha256!,
        }),
      ).rejects.toThrow();

      // Trust workspace, then approve digest
      await host.dispatch('workspace.confirmTrust', {
        workspaceId: ws.id,
        trustToken: ws.trustToken,
        accept: true,
      });
      const approvedSnap = (await host.dispatch('permissions.approveProject', {
        workspaceId: ws.id,
        sha256: untrustedSnap.projectStatus.currentSha256!,
      })) as {
        projectRules: Array<{ id: string }>;
        projectStatus: { approved: boolean };
      };
      expect(approvedSnap.projectStatus.approved).toBe(true);
      expect(approvedSnap.projectRules.map((r) => r.id)).toEqual(['proj_test']);

      // Upsert & remove global rule
      const afterAdd = (await host.dispatch('permissions.upsert', {
        workspaceId: ws.id,
        scope: 'global',
        rule: {
          action: 'web_fetch',
          resource: 'https://react.dev/*',
          effect: 'allow',
          maxClass: 'network',
        },
      })) as { globalRules: Array<{ id: string; resource: string }> };
      expect(afterAdd.globalRules).toHaveLength(1);
      expect(afterAdd.globalRules[0]?.resource).toBe('https://react.dev/*');

      const afterRemove = (await host.dispatch('permissions.remove', {
        workspaceId: ws.id,
        scope: 'global',
        ruleId: afterAdd.globalRules[0]!.id,
      })) as { globalRules: unknown[] };
      expect(afterRemove.globalRules).toHaveLength(0);
    } finally {
      await host.disconnect();
    }
  });

  it('projects suggestedRule, project/global memory buttons, and P2.1 batchItems into ApprovalDeck', () => {
    const projected = projectNativeApproval({
      workspaceId: 'ws-1',
      workspaceName: 'demo',
      workspaceRoot: '/repo',
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      approvalId: 'appr-1',
      runId: 'run-1',
      toolName: 'write_file',
      capabilities: ['fs:write'],
      description: '{"path":"src/a.ts"}',
      sessionAllowed: true,
      projectRuleAllowed: true,
      riskClass: 'workspace-write',
      suggestedRule: {
        action: 'write_file',
        resource: 'src/**',
        maxClass: 'workspace-write',
      },
      batchItems: [
        {
          id: 'item-1',
          toolName: 'write_file',
          summary: 'src/a.ts',
          impact: { writes: ['src/a.ts'], network: false },
        },
        {
          id: 'item-2',
          toolName: 'write_file',
          summary: 'src/b.ts',
          impact: { writes: ['src/b.ts'], network: false },
        },
      ],
      expiresAt: 2_000_000,
    });

    expect(projected.actions.map((a) => a.id)).toEqual([
      'deny_once',
      'allow_session',
      'allow_project',
      'allow_global',
      'allow_once',
    ]);

    const html = renderToStaticMarkup(
      createElement(ApprovalDeck, {
        approvals: [projected],
        nowMs: 1_990_000,
      }),
    );
    expect(html).toContain('write_file (src/**)');
    expect(html).toContain('已合并 2 项同类待批请求');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('src/a.ts');
    expect(html).toContain('src/b.ts');
    expect(html).toContain('aria-label="更多授权范围"');
    expect(html).toContain('更多授权');
  });

  it('renders PermissionRulesSection with pending project SHA-256 banner and rule rows', () => {
    const html = renderToStaticMarkup(
      createElement(PermissionRulesSection, {
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
        initialSnapshot: {
          globalRules: [
            {
              id: 'g1',
              scope: 'global',
              action: 'web_fetch',
              resource: 'https://react.dev/*',
              effect: 'allow',
              maxClass: 'network',
            },
          ],
          projectRules: [],
          sessionRules: [
            {
              id: 's1',
              scope: 'session',
              action: 'run_command',
              resource: 'pnpm test*',
              effect: 'allow',
              maxClass: 'workspace-write',
            },
          ],
          projectStatus: {
            exists: true,
            trusted: true,
            approved: false,
            currentSha256: 'a'.repeat(64),
            strippedHighRiskCount: 1,
            rules: [
              {
                id: 'p1',
                scope: 'project',
                action: 'run_command',
                resource: 'vitest run*',
                effect: 'allow',
                maxClass: 'workspace-write',
              },
            ],
          },
        },
      }),
    );

    expect(html).toContain('权限规则与审批记忆');
    expect(html).toContain('待确认项目权限规则文件');
    expect(html).toContain('批准项目规则');
    expect(html).toContain('已自动剔除 1 条高危项目 allow 规则');
    expect(html).toContain('https://react.dev/*');
    expect(html).toContain('pnpm test*');
  });

  it('DesktopHost.approve redacts & omits tainted/overlong suggestedRule and clamps impact.writes & batchItems within Zod limits', async () => {
    const homeDir = makeTempDir('kpbl-desk-m5-clamp-home-');
    const events: Notification[] = [];
    let capturedApproval: ApprovalChannel | undefined;

    const fakeState = createPresentation({
      conversationId: 'conv-clamp-1',
      branchId: 'main',
      viewEpoch: 1,
    });
    const fakeHandle = {
      conversationId: 'conv-clamp-1',
      session: {},
      runSkill: vi.fn(async () => {}),
      runWithReferences: vi.fn(async () => {}),
      run: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
      isBusy: (): boolean => false,
      configure: async () => {},
      rename: vi.fn(async () => {}),
      setPinned: vi.fn(async () => {}),
      createBranchWithSummary: vi.fn(async (branchId: string) => ({ branchId, summary: '' })),
      forgetDelegation: vi.fn(),
      snapshot: () => fakeState,
      subscribeEvents: () => () => {},
      configuration: () => ({
        profileId: 'deepseek-flash',
        role: 'default' as const,
        mode: 'Approval' as const,
      }),
      status: () => ({ phase: 'idle' as const }),
      inspection: () => ({
        status: { phase: 'idle' as const },
        skills: { enabled: false, entries: [], diagnostics: [], omitted: 0, diagnosticsOmitted: 0 },
        mcp: { enabled: false, servers: [], diagnostics: [], omitted: 0, diagnosticsOmitted: 0 },
        tasksOmitted: 0,
        truncated: false,
      }),
      subscribeInspection: () => () => {},
      watches: () => [],
      cancelWatch: vi.fn(async () => {}),
      subscribeWatches: () => () => {},
      worktree: () => undefined,
      evidence: async () => ({
        summary: {
          additions: 0,
          deletions: 0,
          truncatedFiles: 0,
          missingFiles: 0,
          references: 0,
          mcpCalls: 0,
          mcpFailures: 0,
          runningDelegations: 0,
        },
        changes: [],
        references: [],
        mcp: [],
        delegations: [],
      }),
    } as unknown as ManagedHostSession;

    const host = new DesktopHost(
      homeDir,
      async (event) => {
        events.push(event);
      },
      async (opts: ManagedSessionOptions) => {
        capturedApproval = opts.approvalChannel;
        return fakeHandle;
      },
    );

    try {
      const ws = host.workspaces.openDefault();
      host.workspaces.confirm(ws.id, ws.trustToken, true);
      const created = (await host.dispatch('session.create', {
        workspaceId: ws.id,
      })) as Output<'session.create'>;

      const secretToken = ['sk', 'liveSecretToken1234567890abcdef'].join('-');
      const hugeWrites = Array.from(
        { length: 80 },
        (_, idx) => `src/file-${idx}-${'x'.repeat(1200)}`,
      );
      const hugeBatch = Array.from({ length: 40 }, (_, idx) => ({
        id: `batch-${idx}`,
        toolName: 'write_file',
        summary: `write ${idx}`,
        impact: {
          writes: Array.from({ length: 70 }, (_, wIdx) => `out/w-${wIdx}-${'y'.repeat(1100)}`),
          network: false,
        },
      }));

      // 1. Secret in suggestedRule.resource -> omitted; oversized writes & batchItems -> clamped
      const p1 = capturedApproval!.requestApproval({
        toolName: 'run_command',
        capabilities: ['exec'],
        input: { command: `curl -H "Authorization: Bearer ${secretToken}"` },
        rootDir: ws.root,
        sessionAllowed: true,
        suggestedRule: {
          action: 'run_command',
          resource: `curl ${secretToken}`,
          maxClass: 'network',
        },
        impact: { writes: hugeWrites, network: true },
        batchItems: hugeBatch,
      });

      await vi.waitFor(() =>
        expect(events.some((e) => e.type === 'approval.requested')).toBe(true),
      );
      const req1 = events.find((e) => e.type === 'approval.requested') as Extract<
        Notification,
        { type: 'approval.requested' }
      >;
      expect(() => NotificationSchema.parse(req1)).not.toThrow();
      expect(req1.suggestedRule).toBeUndefined();
      expect(req1.impact?.writes).toHaveLength(64);
      expect(req1.impact?.writes[0]?.length).toBeLessThanOrEqual(1024);
      expect(req1.batchItems).toHaveLength(32);
      expect(req1.batchItems?.[0]?.impact.writes).toHaveLength(64);
      expect(req1.batchItems?.[0]?.impact.writes[0]?.length).toBeLessThanOrEqual(1024);

      await host.dispatch('approval.reply', {
        workspaceId: ws.id,
        sessionId: created.sessionId,
        runId: req1.runId,
        approvalId: req1.approvalId,
        choice: 'deny_once',
      });
      await p1;

      // 2. Overlong suggestedRule.resource (> 512) -> omitted
      events.length = 0;
      const p2 = capturedApproval!.requestApproval({
        toolName: 'write_file',
        capabilities: ['fs:write'],
        input: { path: 'src/a.ts' },
        rootDir: ws.root,
        sessionAllowed: true,
        suggestedRule: {
          action: 'write_file',
          resource: `src/${'a'.repeat(600)}`,
          maxClass: 'workspace-write',
        },
      });
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === 'approval.requested')).toBe(true),
      );
      const req2 = events.find((e) => e.type === 'approval.requested') as Extract<
        Notification,
        { type: 'approval.requested' }
      >;
      expect(() => NotificationSchema.parse(req2)).not.toThrow();
      expect(req2.suggestedRule).toBeUndefined();
      await host.dispatch('approval.reply', {
        workspaceId: ws.id,
        sessionId: created.sessionId,
        runId: req2.runId,
        approvalId: req2.approvalId,
        choice: 'deny_once',
      });
      await p2;
    } finally {
      await host.disconnect();
    }
  });
});
