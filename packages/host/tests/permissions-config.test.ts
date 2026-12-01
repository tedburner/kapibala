import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type ApprovalRequest,
  type LogEvent,
  type LogSink,
  StructuredLogger,
} from '@kiturone/kapibala';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PermissionsConfigService,
  SessionApprovalHub,
  TrustDigestsStore,
  computeContentSha256,
  loadSettings,
  trustProject,
} from '../src/host/internal.js';
import { SERVER_CAPABILITIES, validateRequest, validateResponse } from '../src/protocol/index.js';

class MemorySink implements LogSink {
  readonly events: LogEvent[] = [];
  async write(event: LogEvent): Promise<void> {
    this.events.push(event);
  }
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync.native(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M5.2 Host TrustDigestsStore & PermissionsConfigService (016 §6/§10)', () => {
  it('stores trust digests strictly in ~/.kapibala/trust-digests.json and never inside project directory', () => {
    const homeDir = makeTempDir('kpbl-m5-home-');
    const projectRoot = makeTempDir('kpbl-m5-proj-');
    const store = new TrustDigestsStore({ homeDir });

    const digest = computeContentSha256('{"version":1,"rules":[]}');
    expect(store.isApproved(projectRoot, 'permissions', digest)).toBe(false);

    store.approve(projectRoot, 'permissions', digest);
    expect(store.isApproved(projectRoot, 'permissions', digest)).toBe(true);
    expect(fs.existsSync(path.join(homeDir, '.kapibala', 'trust-digests.json'))).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, '.kapibala', 'trust-digests.json'))).toBe(false);

    // Corrupt trust-digests.json fails closed (unapproved)
    fs.writeFileSync(path.join(homeDir, '.kapibala', 'trust-digests.json'), '{bad json', 'utf8');
    expect(store.isApproved(projectRoot, 'permissions', digest)).toBe(false);
  });

  it('ignores project permissions.json when project is untrusted and blocks unapproved or tampered SHA-256 digests', async () => {
    const homeDir = makeTempDir('kpbl-m5-home-');
    const projectRoot = makeTempDir('kpbl-m5-proj-');
    const opSink = new MemorySink();
    const auditSink = new MemorySink();
    const logger = new StructuredLogger({ operationSink: opSink, auditSink });

    fs.mkdirSync(path.join(projectRoot, '.kapibala'), { recursive: true });
    const rawProjectFile = JSON.stringify(
      {
        version: 1,
        rules: [
          {
            id: 'p-test',
            action: 'run_command',
            resource: 'pnpm test*',
            effect: 'allow',
            maxClass: 'workspace-write',
          },
          {
            id: 'p-bad-net',
            action: 'web_fetch',
            resource: 'https://evil.example/*',
            effect: 'allow',
            maxClass: 'network',
          },
          {
            id: 'p-bad-dest',
            action: 'run_command',
            resource: 'rm -rf*',
            effect: 'allow',
            maxClass: 'destructive',
          },
          {
            id: 'p-deny-net',
            action: 'web_fetch',
            resource: 'https://blocked.example/*',
            effect: 'deny',
            maxClass: 'network',
          },
        ],
      },
      null,
      2,
    );
    const projectPermPath = path.join(projectRoot, '.kapibala', 'permissions.json');
    fs.writeFileSync(projectPermPath, rawProjectFile, 'utf8');

    const service = new PermissionsConfigService({
      homeDir,
      projectRoot,
      eventLogger: logger,
      sessionId: 'sess-test',
    });

    // 1. Untrusted project -> project rules completely inactive
    const snapUntrusted = service.getSnapshot();
    expect(snapUntrusted.projectStatus.exists).toBe(true);
    expect(snapUntrusted.projectStatus.trusted).toBe(false);
    expect(snapUntrusted.projectStatus.approved).toBe(false);
    expect(service.getEffectiveScopedRules()).toEqual([]);

    // Trying to approve while untrusted must fail
    await expect(
      service.approveProject(snapUntrusted.projectStatus.currentSha256),
    ).rejects.toThrow();

    // 2. Trust the project -> still inactive until SHA-256 digest is approved!
    trustProject(loadSettings({ homeDir }).settings, projectRoot, { homeDir });
    const snapPending = service.getSnapshot();
    expect(snapPending.projectStatus.trusted).toBe(true);
    expect(snapPending.projectStatus.approved).toBe(false);
    expect(snapPending.projectStatus.strippedHighRiskCount).toBe(2);
    // High-risk project allow rules (network + destructive) stripped; safe allow + deny remain
    expect(snapPending.projectStatus.rules.map((r) => r.id)).toEqual(['p-test', 'p-deny-net']);
    expect(service.getEffectiveScopedRules()).toEqual([]);

    // 3. Approve SHA-256 digest -> rules activate immediately & emit audit log
    const approvedSnap = await service.approveProject(snapPending.projectStatus.currentSha256);
    expect(approvedSnap.projectStatus.approved).toBe(true);
    expect(service.getEffectiveScopedRules().map((r) => r.rule.id)).toEqual([
      'p-test',
      'p-deny-net',
    ]);
    expect(
      auditSink.events.some(
        (e) =>
          e.channel === 'audit' &&
          e.domain === 'host.permission' &&
          e.event === 'permission.project_digest_approved',
      ),
    ).toBe(true);

    // 4. Modify project permissions.json externally (simulating git pull tampering) -> immediately deactivates!
    fs.writeFileSync(
      projectPermPath,
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'p-tampered',
            action: 'run_command',
            resource: 'pnpm build*',
            effect: 'allow',
            maxClass: 'workspace-write',
          },
        ],
      }),
      'utf8',
    );
    const snapTampered = service.getSnapshot();
    expect(snapTampered.projectStatus.approved).toBe(false);
    expect(service.getEffectiveScopedRules()).toEqual([]);
  });

  it('rejects project allow rules with maxClass > workspace-write on upsert, supports live reload, and writes audit logs', async () => {
    const homeDir = makeTempDir('kpbl-m5-home-');
    const projectRoot = makeTempDir('kpbl-m5-proj-');
    trustProject(loadSettings({ homeDir }).settings, projectRoot, { homeDir });

    const auditSink = new MemorySink();
    const logger = new StructuredLogger({ operationSink: new MemorySink(), auditSink });
    const service = new PermissionsConfigService({
      homeDir,
      projectRoot,
      eventLogger: logger,
      sessionId: 'sess-write',
    });

    // Reject network allow in project scope
    await expect(
      service.upsertRule('project', {
        action: 'web_fetch',
        resource: 'https://react.dev/*',
        effect: 'allow',
        maxClass: 'network',
      }),
    ).rejects.toThrow(/workspace-write/i);

    // Allow global network rule
    const globalRule = await service.upsertRule('global', {
      action: 'web_fetch',
      resource: 'https://react.dev/*',
      effect: 'allow',
      maxClass: 'network',
    });
    expect(globalRule.id).toBeTruthy();

    // Allow project workspace-write rule -> auto-approves digest in ~/.kapibala/trust-digests.json
    const projectRule = await service.upsertRule('project', {
      action: 'run_command',
      resource: 'pnpm test*',
      effect: 'allow',
      maxClass: 'workspace-write',
    });
    expect(service.getEffectiveScopedRules().map((r) => r.rule.id)).toEqual(
      expect.arrayContaining([globalRule.id, projectRule.id]),
    );
    expect(fs.existsSync(path.join(projectRoot, '.kapibala', 'trust-digests.json'))).toBe(false);
    expect(fs.existsSync(path.join(homeDir, '.kapibala', 'trust-digests.json'))).toBe(true);

    // Remove rule -> live reload removes it immediately
    const removed = await service.removeRule('project', projectRule.id);
    expect(removed).toBe(true);
    expect(service.getEffectiveScopedRules().map((r) => r.rule.id)).toEqual([globalRule.id]);

    // Verify audit logs emitted without raw absolute paths
    const auditEvents = auditSink.events.filter((e) => e.domain === 'host.permission');
    expect(auditEvents.map((e) => e.event)).toEqual(
      expect.arrayContaining(['permission.rule_upserted', 'permission.rule_removed']),
    );
    for (const ev of auditEvents) {
      expect(JSON.stringify(ev.fields)).not.toContain(projectRoot);
      expect(JSON.stringify(ev.fields)).not.toContain(homeDir);
    }
  });

  it('SessionApprovalHub batches concurrent identical-class ask requests into one upstream prompt (P2.1)', async () => {
    const auditSink = new MemorySink();
    const logger = new StructuredLogger({ operationSink: new MemorySink(), auditSink });
    const upstreamPrompts: ApprovalRequest[] = [];
    const hub = new SessionApprovalHub(
      {
        requestApproval: async (req) => {
          upstreamPrompts.push(req);
          return 'allow_once';
        },
      },
      { eventLogger: logger, sessionId: 'sess-hub' },
    );
    const channel = hub.createRootChannel();

    const makeWriteReq = (filePath: string): ApprovalRequest => ({
      toolName: 'write_file',
      capabilities: ['fs:write'],
      input: { path: filePath, content: 'ok' },
      rootDir: '/repo',
      sessionAllowed: true,
      riskClass: 'workspace-write',
      suggestedRule: { action: 'write_file', resource: 'src/**', maxClass: 'workspace-write' },
      projectRuleAllowed: true,
      impact: { writes: [filePath], network: false },
    });

    const [c1, c2, c3] = await Promise.all([
      channel.requestApproval(makeWriteReq('src/a.ts')),
      channel.requestApproval(makeWriteReq('src/b.ts')),
      channel.requestApproval(makeWriteReq('src/c.ts')),
    ]);

    expect([c1, c2, c3]).toEqual(['allow_once', 'allow_once', 'allow_once']);
    expect(upstreamPrompts).toHaveLength(1);
    expect(upstreamPrompts[0]?.batchItems).toHaveLength(3);
    expect(
      auditSink.events.some(
        (e) =>
          e.channel === 'audit' &&
          e.domain === 'host.permission' &&
          e.event === 'permission.batch_decided',
      ),
    ).toBe(true);

    // Distinct tool or non-batchable riskClass (e.g. network web_fetch) stays unmerged
    upstreamPrompts.length = 0;
    const fetchReq: ApprovalRequest = {
      toolName: 'web_fetch',
      capabilities: ['net:outbound'],
      input: { url: 'https://react.dev/d' },
      rootDir: '/repo',
      sessionAllowed: true,
      riskClass: 'network',
      suggestedRule: { action: 'web_fetch', resource: 'https://react.dev/*', maxClass: 'network' },
      projectRuleAllowed: false,
      impact: { writes: [], network: true },
    };
    await Promise.all([
      channel.requestApproval(fetchReq),
      channel.requestApproval(makeWriteReq('src/x.ts')),
    ]);
    expect(upstreamPrompts).toHaveLength(2);
    expect(upstreamPrompts[0]?.batchItems).toBeUndefined();
    expect(upstreamPrompts[1]?.batchItems).toBeUndefined();
  });

  it('registers wire v2 capability "permission-rules" and validates new permission RPC schemas', () => {
    expect(SERVER_CAPABILITIES).toContain('permission-rules');
    expect(
      validateRequest({
        jsonrpc: '2.0',
        id: 'c:1',
        method: 'permissions/list',
        params: { workspaceRoot: '/repo' },
      }).ok,
    ).toBe(true);
    expect(
      validateRequest({
        jsonrpc: '2.0',
        id: 'c:2',
        method: 'permissions/upsert',
        params: {
          scope: 'global',
          rule: {
            action: 'run_command',
            resource: 'pnpm test*',
            effect: 'allow',
            maxClass: 'workspace-write',
          },
        },
      }).ok,
    ).toBe(true);
    expect(
      validateResponse(
        {
          jsonrpc: '2.0',
          id: 's:1',
          result: { choice: 'allow_project' },
        },
        'approval/request',
      ).ok,
    ).toBe(true);
    expect(
      validateResponse(
        {
          jsonrpc: '2.0',
          id: 's:2',
          result: { choice: 'allow_global' },
        },
        'approval/request',
      ).ok,
    ).toBe(true);
  });

  it('C2: rejects upsertRule on unapproved project permissions.json, blocks removeRule on untrusted project, and preserves unapproved state when remaining rules exist', async () => {
    const homeDir = makeTempDir('kpbl-c2-home-');
    const projectRoot = makeTempDir('kpbl-c2-proj-');
    fs.mkdirSync(path.join(projectRoot, '.kapibala'), { recursive: true });
    const projectPermPath = path.join(projectRoot, '.kapibala', 'permissions.json');
    fs.writeFileSync(
      projectPermPath,
      JSON.stringify(
        {
          version: 1,
          rules: [
            {
              id: 'existing-1',
              action: 'run_command',
              resource: 'pnpm test*',
              effect: 'allow',
              maxClass: 'workspace-write',
            },
            {
              id: 'existing-2',
              action: 'write_file',
              resource: 'src/**',
              effect: 'allow',
              maxClass: 'workspace-write',
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const service = new PermissionsConfigService({ homeDir, projectRoot });

    // 1. Untrusted project -> removeRule MUST reject and leave file untouched
    await expect(service.removeRule('project', 'existing-1')).rejects.toThrow(/PROJECT_UNTRUSTED/i);
    expect(service.getSnapshot().projectStatus.rules.map((r) => r.id)).toEqual([
      'existing-1',
      'existing-2',
    ]);

    // 2. Trusted project with unapproved existing permissions.json -> upsertRule MUST reject and NOT approve
    trustProject(loadSettings({ homeDir }).settings, projectRoot, { homeDir });
    await expect(
      service.upsertRule('project', {
        action: 'write_file',
        resource: 'docs/**',
        effect: 'allow',
        maxClass: 'workspace-write',
      }),
    ).rejects.toThrow(/PROJECT_PERMISSIONS_UNAPPROVED/i);
    expect(service.getSnapshot().projectStatus.approved).toBe(false);
    expect(service.getEffectiveScopedRules()).toEqual([]);

    // 3. Trusted project with unapproved existing permissions.json -> removeRule removes 1 of 2 rules
    //    and MUST NOT silently approve the remaining rule!
    const removedFirst = await service.removeRule('project', 'existing-1');
    expect(removedFirst).toBe(true);
    expect(service.getSnapshot().projectStatus.rules.map((r) => r.id)).toEqual(['existing-2']);
    expect(service.getSnapshot().projectStatus.approved).toBe(false);
    expect(service.getEffectiveScopedRules()).toEqual([]);

    // 4. Removing the last remaining rule leaves an empty rules list and may safely approve the empty file
    const removedLast = await service.removeRule('project', 'existing-2');
    expect(removedLast).toBe(true);
    expect(service.getSnapshot().projectStatus.rules).toEqual([]);
    expect(service.getSnapshot().projectStatus.approved).toBe(true);
  });

  it('I5: SessionApprovalHub.dispose() aborts in-flight flushed P2.1 batch approvals and settles all callers immediately', async () => {
    let capturedSignal: AbortSignal | undefined;
    const hub = new SessionApprovalHub({
      requestApproval: (_req, signal) => {
        capturedSignal = signal;
        return new Promise(() => {
          // 模拟上游弹窗挂起未响应
        });
      },
    });
    const channel = hub.createRootChannel();
    const makeReq = (url: string): ApprovalRequest => ({
      toolName: 'web_fetch',
      capabilities: ['net:outbound'],
      input: { url },
      rootDir: '/repo',
      sessionAllowed: true,
      riskClass: 'network',
      suggestedRule: { action: 'web_fetch', resource: 'https://react.dev/*', maxClass: 'network' },
      projectRuleAllowed: false,
      impact: { writes: [], network: true },
    });

    const p1 = channel.requestApproval(makeReq('https://react.dev/1'));
    const p2 = channel.requestApproval(makeReq('https://react.dev/2'));
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal!.aborted).toBe(false);

    hub.dispose();
    expect(capturedSignal!.aborted).toBe(true);
    await expect(Promise.all([p1, p2])).resolves.toEqual(['cancel', 'cancel']);
  });
});
