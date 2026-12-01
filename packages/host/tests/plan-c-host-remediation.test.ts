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

class MemorySink implements LogSink {
  readonly events: LogEvent[] = [];
  async write(event: LogEvent): Promise<void> {
    this.events.push(event);
  }
}
import { ContextInspector } from '../src/host/context/inspector.js';
import { ExternalSessionService } from '../src/host/external/service.js';
import type {
  ExternalApprovalDecision,
  ExternalDriverSessionHandle,
  ExternalHarnessDriver,
} from '../src/host/external/types.js';
import { HooksConfigService } from '../src/host/hooks/config.js';
import { HostObservabilityHub } from '../src/host/observability.js';
import { PermissionsConfigService } from '../src/host/resource/permissions-config.js';
import { TrustDigestsStore } from '../src/host/resource/trust-digests.js';
import { loadSettings, trustProject } from '../src/host/settings.js';
import { MAX_APPROVAL_BATCH_SIZE, SessionApprovalHub } from '../src/host/subagent-approval.js';
import { matchesSchema } from '../src/protocol/validate.js';
import { summarizeToolGroup } from '../src/view-model/tool-summary.js';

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

describe('Plan C Track 2 Host remediation regression suite', () => {
  it('enforces minimum and maximum bounds on schema type "number"', () => {
    const schema = { type: 'number' as const, minimum: 0.5, maximum: 2.5 };
    expect(matchesSchema(0.5, schema)).toBe(true);
    expect(matchesSchema(1.25, schema)).toBe(true);
    expect(matchesSchema(2.5, schema)).toBe(true);
    expect(matchesSchema(0.49, schema)).toBe(false);
    expect(matchesSchema(2.51, schema)).toBe(false);
    expect(matchesSchema(Number.NaN, schema)).toBe(false);
    // Unbounded number still accepts negative finite floats
    expect(matchesSchema(-42.5, { type: 'number' })).toBe(true);
  });

  it('SessionApprovalHub cancels individual batch item without aborting remaining items, caches allow_project/allow_global, and splits >32 items', async () => {
    // 1. Independent cancellation of 1 of 2 items
    let resolveUpstream!: (choice: 'allow_project') => void;
    let capturedSignal: AbortSignal | undefined;
    const hub = new SessionApprovalHub({
      requestApproval: (_req, signal) => {
        capturedSignal = signal;
        return new Promise((resolve) => {
          resolveUpstream = resolve;
        });
      },
    });
    const makeReq = (filePath: string, projectRuleAllowed = true): ApprovalRequest => ({
      toolName: 'write_file',
      capabilities: ['fs:write'],
      input: { path: filePath, content: 'x' },
      rootDir: '/repo',
      sessionAllowed: true,
      riskClass: 'workspace-write',
      suggestedRule: { action: 'write_file', resource: 'src/**', maxClass: 'workspace-write' },
      projectRuleAllowed,
      impact: { writes: [filePath], network: false },
    });

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const resumed: string[] = [];
    const p1 = hub.requestThroughHub(makeReq('src/a.ts'), {
      canWriteTreeCache: true,
      signal: ac1.signal,
      onBeforePrompt: () => () => resumed.push('item1'),
    });
    const p2 = hub.requestThroughHub(makeReq('src/b.ts'), {
      canWriteTreeCache: true,
      signal: ac2.signal,
      onBeforePrompt: () => () => resumed.push('item2'),
    });

    // Wait for batch microtask flush
    await new Promise((r) => setTimeout(r, 15));
    expect(capturedSignal?.aborted).toBe(false);

    // Abort item 1 only -> resolves immediately and runs item1 resumeHook; batch remains open!
    ac1.abort();
    expect(await p1).toBe('cancel');
    expect(resumed).toEqual(['item1']);
    expect(capturedSignal?.aborted).toBe(false);

    // Resolve batch with allow_project -> item 2 receives allow_project and does NOT populate tree allow cache
    // (project/global rules are evaluated live via PermissionsConfigService so deletion/digest invalidation takes effect immediately)
    resolveUpstream('allow_project');
    expect(await p2).toBe('allow_project');
    expect(resumed).toEqual(['item1', 'item2']);
    expect(hub.cache.get(makeReq('src/b.ts'))).toBeUndefined();

    // 1b. Batch request fingerprint binds all members: caching item A must NOT allow a merged batch [A, B]
    const batchFpHub = new SessionApprovalHub({
      requestApproval: async () => 'allow_once',
    });
    const reqA = makeReq('src/a.ts');
    const reqB = makeReq('src/b.ts');
    batchFpHub.cache.set(reqA, 'allow');
    expect(batchFpHub.cache.get(reqA)).toBe('allow');
    const { mergeApprovalBatchRequests } = await import('@kiturone/kapibala');
    const mergedAB = mergeApprovalBatchRequests([reqA, reqB]);
    expect(batchFpHub.cache.get(mergedAB)).toBeUndefined();

    // 2. Single upstream allow_project when projectRuleAllowed=false does NOT populate tree allow cache
    const hubNoProj = new SessionApprovalHub({
      requestApproval: async () => 'allow_project',
    });
    const reqNoProj = makeReq('src/no-proj.ts', false);
    await hubNoProj.requestThroughHub(
      { ...reqNoProj, suggestedRule: undefined },
      { canWriteTreeCache: true },
    );
    expect(hubNoProj.cache.get({ ...reqNoProj, suggestedRule: undefined })).toBeUndefined();

    // 3. Batch size > 32 is split into chunks of <= MAX_APPROVAL_BATCH_SIZE (32)
    const batchSizes: number[] = [];
    const bigHub = new SessionApprovalHub({
      requestApproval: async (req) => {
        batchSizes.push(req.batchItems?.length ?? 1);
        return 'allow_once';
      },
    });
    const requests = Array.from({ length: MAX_APPROVAL_BATCH_SIZE + 5 }, (_, i) =>
      bigHub.createRootChannel().requestApproval(makeReq(`src/file-${i}.ts`)),
    );
    const results = await Promise.all(requests);
    expect(results.every((c) => c === 'allow_once')).toBe(true);
    expect(batchSizes).toEqual([32, 5]);
  });

  it('serializes concurrent file writes in PermissionsConfigService, TrustDigestsStore, and HooksConfigService without lost updates', async () => {
    const homeDir = makeTempDir('kpbl-lock-home-');
    const projectRoot = makeTempDir('kpbl-lock-proj-');
    trustProject(loadSettings({ homeDir }).settings, projectRoot, { homeDir });

    const permSvc = new PermissionsConfigService({ homeDir, projectRoot });
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        permSvc.upsertRule('global', {
          action: 'write_file',
          resource: `src/dir-${idx}/**`,
          effect: 'allow',
          maxClass: 'workspace-write',
        }),
      ),
    );
    expect(permSvc.getSnapshot().globalRules).toHaveLength(8);

    const digests = new TrustDigestsStore({ homeDir });
    const fakeSha = 'a'.repeat(64);
    const p1 = makeTempDir('kpbl-lock-p1-');
    const p2 = makeTempDir('kpbl-lock-p2-');
    digests.approve(p1, 'permissions', fakeSha);
    digests.approve(p2, 'hooks', fakeSha);
    expect(digests.isApproved(p1, 'permissions', fakeSha)).toBe(true);
    expect(digests.isApproved(p2, 'hooks', fakeSha)).toBe(true);

    fs.mkdirSync(path.join(homeDir, '.kapibala'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.kapibala', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          Stop: [
            { id: 'h1', command: 'echo 1' },
            { id: 'h2', command: 'echo 2' },
            { id: 'h3', command: 'echo 3' },
            { id: 'h4', command: 'echo 4' },
          ],
        },
      }),
      'utf8',
    );
    const hookSvc = new HooksConfigService({ homeDir, projectRoot });
    await Promise.all([
      hookSvc.setHookEnabled('h1', false, 'global'),
      hookSvc.setHookEnabled('h2', false, 'global'),
      hookSvc.setHookEnabled('h3', false, 'global'),
      hookSvc.setHookEnabled('h4', false, 'global'),
    ]);
    const finalHooks = hookSvc.getSnapshot().globalHooks;
    expect(finalHooks.every((h) => h.enabled === false)).toBe(true);
  });

  it('ExternalSessionService classifies reject_always as deny and does not hang if auditExternal fails', async () => {
    const homeDir = makeTempDir('kpbl-ext-audit-home-');
    const workspaceRoot = makeTempDir('kpbl-ext-audit-ws-');
    trustProject(loadSettings({ homeDir }).settings, workspaceRoot, { homeDir });

    const auditSink = new MemorySink();
    let failNextAudit = false;
    const baseLogger = new StructuredLogger({ operationSink: new MemorySink(), auditSink });
    const flakyLogger = {
      record: baseLogger.record.bind(baseLogger),
      recordAudit: async (input: Parameters<StructuredLogger['recordAudit']>[0]) => {
        if (failNextAudit) {
          failNextAudit = false;
          throw new Error('AUDIT_DISK_FULL');
        }
        return baseLogger.recordAudit(input);
      },
    };

    const driverDecisions: ExternalApprovalDecision[] = [];
    let emitApproval!: (id: string) => void;
    let finishTurn!: () => void;

    const fakeDriver: ExternalHarnessDriver = {
      transport: 'acp',
      inspect: async () => ({ available: true, status: 'ready', loadSupported: false }),
      open: async ({ onEvent }) => {
        emitApproval = (callId: string) => {
          onEvent({
            type: 'approval_requested',
            requestId: `req-${callId}`,
            toolCallId: callId,
            toolTitle: 'run_command',
            target: 'rm -rf /tmp/x',
            options: [
              { optionId: 'opt-reject-always', label: 'Always Reject', kind: 'reject_always' },
              { optionId: 'opt-allow', label: 'Allow', kind: 'allow_once' },
            ],
            respond: (decision) => {
              driverDecisions.push(decision);
            },
          });
        };
        const handle: ExternalDriverSessionHandle = {
          pid: undefined,
          prompt: async () => {
            await new Promise<void>((resolve) => {
              finishTurn = resolve;
            });
            return { stopReason: 'completed' };
          },
          cancel: async () => {
            finishTurn?.();
          },
          close: async () => {
            finishTurn?.();
          },
        };
        return { handle, nativeSessionId: 'native-1', resumable: false };
      },
    };

    const service = new ExternalSessionService({
      homeDir,
      eventLogger: flakyLogger,
      drivers: { acp: fakeDriver },
    });
    service.saveCustomHarness({
      id: 'fake-acp',
      name: 'Fake ACP',
      command: process.execPath,
      args: [],
      enabled: true,
    });

    const opened = await service.openSession({ workspaceRoot, harnessId: 'fake-acp' });
    const promptPromise = service.promptSession({ sessionId: opened.session.id, text: 'hi' });
    await new Promise((r) => setTimeout(r, 20));

    // 1. reject_always must be audited with decision: 'deny'
    emitApproval('call-1');
    const snap1 = service.getSnapshot(opened.session.id);
    expect(snap1.approvals).toHaveLength(1);
    await service.approveSession({
      sessionId: opened.session.id,
      approvalId: snap1.approvals[0]!.approvalId,
      optionId: 'opt-reject-always',
    });
    expect(driverDecisions.at(-1)).toEqual({ outcome: 'selected', optionId: 'opt-reject-always' });
    const decidedEvent = auditSink.events.find((e) => e.event === 'external.approval_decided');
    expect(decidedEvent?.fields.decision).toBe('deny');

    // 2. If auditExternal throws, driver still receives cancelled and status leaves waiting_approval
    emitApproval('call-2');
    const snap2 = service.getSnapshot(opened.session.id);
    expect(snap2.session.status).toBe('waiting_approval');
    failNextAudit = true;
    await expect(
      service.approveSession({
        sessionId: opened.session.id,
        approvalId: snap2.approvals[0]!.approvalId,
        optionId: 'opt-allow',
      }),
    ).rejects.toThrow('AUDIT_DISK_FULL');
    expect(driverDecisions.at(-1)).toEqual({ outcome: 'cancelled' });
    expect(service.getSnapshot(opened.session.id).session.status).not.toBe('waiting_approval');

    finishTurn();
    await promptPromise.catch(() => {});
    await service.dispose();
  });

  it('ContextInspector deduplicates records by attemptId/recordId and tolerates eventLogger failures', async () => {
    const failingLogger = {
      record: vi.fn().mockRejectedValue(new Error('LOGGER_BROKEN')),
      recordAudit: vi.fn().mockResolvedValue(undefined),
    };
    const inspector = new ContextInspector({ eventLogger: failingLogger });

    const mockSession = {
      inspectContextAnatomy: async () => ({
        conversationId: 'conv-dedup',
        profile: {
          id: 'deepseek-flash',
          name: 'DeepSeek Flash',
          provider: 'openai-compatible',
          modelName: 'deepseek-chat',
          baseURL: 'https://api.deepseek.com',
          apiKeyEnv: 'DEEPSEEK_API_KEY',
          contextWindow: 64_000,
          maxOutputTokens: 4_096,
        },
        baseSystemPrompt: 'system',
        visibleTools: [],
        skillCatalogText: '',
        instructionSources: [],
        rawHistory: [],
        projectedHistory: [],
        prunedToolCalls: new Set<string>(),
        records: [
          {
            schemaVersion: 2,
            type: 'checkpoint',
            recordId: 'rec-cp-1',
            timestamp: 1,
            parentId: null,
            payload: {},
          },
          {
            schemaVersion: 2,
            type: 'checkpoint',
            recordId: 'rec-cp-1',
            timestamp: 1,
            parentId: null,
            payload: {},
          },
          {
            schemaVersion: 2,
            type: 'usage',
            recordId: 'rec-u-1',
            timestamp: 2,
            parentId: null,
            payload: {
              role: 'primary',
              attemptId: 'run1:step1',
              modelId: 'deepseek-flash',
              usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
            },
          },
          {
            schemaVersion: 2,
            type: 'usage',
            recordId: 'rec-u-2',
            timestamp: 3,
            parentId: null,
            payload: {
              role: 'primary',
              attemptId: 'run1:step1',
              modelId: 'deepseek-flash',
              usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
            },
          },
        ],
      }),
      getStats: () => ({
        totalTurns: 1,
        totalTokens: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
        costAvailable: false,
      }),
    };

    const result = await inspector.inspectManagedSession({
      session: mockSession as never,
      projectRoot: '/repo',
    });
    expect(result.eventsSummary.compactions).toBe(1);
    expect(result.stepTrends).toHaveLength(1);
    expect(result.turnTrends).toHaveLength(1);
    expect(failingLogger.record).toHaveBeenCalledTimes(1);
  });

  it('HostObservabilityHub.forDomain resolves lazy sessionId getter dynamically', async () => {
    const auditSink = new MemorySink();
    const hub = new HostObservabilityHub({
      operationSink: new MemorySink(),
      auditSink,
    });
    let currentId = 'host';
    const logger = hub.forDomain('host.permission', () => currentId);
    currentId = 'conv-real-123';
    await logger.recordAudit({
      level: 'info',
      domain: 'host.permission',
      event: 'permission.rule_upserted',
      sessionId: '',
      fields: { decision: 'allow' },
    });
    expect(auditSink.events[0]?.sessionId).toBe('conv-real-123');
  });

  it('summarizeToolGroup includes multi_edit and apply_patch file verbs', () => {
    expect(
      summarizeToolGroup([
        {
          callId: '1',
          name: 'multi_edit',
          displayName: 'Multi Edit',
          invocation: 'src/a.ts',
          input: '{}',
          status: 'succeeded',
        },
        {
          callId: '2',
          name: 'multi_edit',
          displayName: 'Multi Edit',
          invocation: 'src/b.ts',
          input: '{}',
          status: 'succeeded',
        },
      ])?.text,
    ).toBe('已编辑 2 个文件');

    expect(
      summarizeToolGroup([
        {
          callId: '3',
          name: 'apply_patch',
          displayName: 'Apply Patch',
          invocation: 'patch',
          input: '{}',
          status: 'succeeded',
        },
      ])?.text,
    ).toBe('已应用补丁 1 个文件');
  });
});
