import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOG_DOMAINS, queryLogEvents } from '@kiturone/kapibala';
import { McpServerManager } from '@kiturone/kapibala-mcp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_TOOL_DISPLAY,
  CheckpointService,
  ExternalSessionService,
  HOST_SUBSYSTEM_LOG_MANIFEST,
  HostObservabilityHub,
  McpServerApprovalStore,
  WatchService,
  WorktreeService,
  createApprovedStartAuthorizer,
  toggleExternalHarness,
} from '../src/internal.js';
import type { ExternalHarnessDriver } from '../src/internal.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync.native(dir);
}

function initGitRepo(repoDir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@kapibala.local'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Kapibala Test'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M1.2 HostObservabilityHub & Subsystem Wiring', () => {
  it('registers all host subsystem directories and built-in tools in HOST_SUBSYSTEM_LOG_MANIFEST', () => {
    const validDomains = new Set<string>(LOG_DOMAINS);
    for (const dir of ['checkpoint', 'external', 'resource', 'ui', 'watch', 'worktree']) {
      const entry = HOST_SUBSYSTEM_LOG_MANIFEST[dir];
      expect(entry, `missing subsystem ${dir}`).toBeDefined();
      expect(validDomains.has(entry!.domain)).toBe(true);
    }
    for (const toolName of Object.keys(BUILTIN_TOOL_DISPLAY)) {
      const entry = HOST_SUBSYSTEM_LOG_MANIFEST[toolName];
      expect(entry, `missing builtin tool ${toolName}`).toBeDefined();
      expect(validDomains.has(entry!.domain)).toBe(true);
    }
  });

  it('persists Worktree, Checkpoint (including slow-disk circuit breaker), Watch, External, and MCP operation + audit events to disk', async () => {
    const homeDir = makeTempDir('kpbl-obs-home-');
    const repoDir = makeTempDir('kpbl-obs-repo-');
    initGitRepo(repoDir);

    const hub = new HostObservabilityHub({
      homeDir,
      process: 'agent-host',
    });

    // 1. WorktreeService create & remove
    const worktrees = new WorktreeService({
      homeDir,
      eventLogger: hub.forDomain('host.worktree'),
    });
    const createdWt = await worktrees.create({
      projectRoot: repoDir,
      name: 'obs-test',
    });
    await worktrees.remove({ id: createdWt.record.id, force: true });

    // 2. CheckpointService snapshot, restore, and slow-disk timeout circuit-breaker trip
    const checkpoints = new CheckpointService({
      homeDir,
      eventLogger: hub.forDomain('host.checkpoint'),
    });
    const pre0 = await checkpoints.capturePreTurn({
      projectRoot: repoDir,
      executionRoot: repoDir,
      sessionId: 'sess-cp',
      ordinal: 0,
    });
    expect(pre0.captured).toBe(true);
    if (pre0.captured) {
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# modified\n', 'utf8');
      await checkpoints.capturePostTurn({
        projectRoot: repoDir,
        executionRoot: repoDir,
        sessionId: 'sess-cp',
        ordinal: 0,
        startTree: pre0.startTree,
        startCommitOid: pre0.commitOid,
      });
      await checkpoints.restore({
        projectRoot: repoDir,
        executionRoot: repoDir,
        sessionId: 'sess-cp',
        targetOrdinal: -1,
        force: true,
      });
    }

    // Force slow-disk timeout twice to trip PRE_TURN_TIMEOUT_CIRCUIT_THRESHOLD (2)
    let fakeClock = 1_000_000;
    const slowCheckpoints = new CheckpointService({
      homeDir,
      eventLogger: hub.forDomain('host.checkpoint'),
      now: () => {
        fakeClock += 6_000;
        return fakeClock;
      },
    });
    await slowCheckpoints.capturePreTurn({
      projectRoot: repoDir,
      executionRoot: repoDir,
      sessionId: 'sess-slow',
      ordinal: 0,
      timeoutMs: 1,
    });
    await slowCheckpoints.capturePreTurn({
      projectRoot: repoDir,
      executionRoot: repoDir,
      sessionId: 'sess-slow',
      ordinal: 1,
      timeoutMs: 1,
    });

    // 3. WatchService arm, fire, cancel, and 60s cooldown suppression
    let watchNow = 10_000;
    const watchStates: import('@kiturone/kapibala').WatchState[] = [];
    const watches = new WatchService({
      workspaceRoot: repoDir,
      sessionId: 'sess-watch',
      eventLogger: hub.forDomain('host.watch', 'sess-watch'),
      now: () => watchNow,
      store: {
        readWatchStates: async () => watchStates,
        appendWatchState: async (s) => {
          watchStates.push(s);
        },
        getActiveBranchId: () => 'main',
      },
      deliver: async () => true,
      resume: async () => {},
      isIdle: () => true,
      probePort: async () => true,
    });
    await watches.start();
    const w1 = await watches.register({
      kind: 'file_change',
      target: 'README.md',
      deadlineAt: watchNow + 60_000,
    });
    await watches.cancel(w1.watchId);

    // Trigger two rapid port_ready fires within 60s to trigger cooldown suppression
    watchNow = 100_000;
    await watches.register({
      kind: 'port_ready',
      target: '43210',
      deadlineAt: watchNow + 10,
    });
    await new Promise((r) => setTimeout(r, 40));
    watchNow = 110_000; // only 10s elapsed (< 60s cooldown)
    await watches.register({
      kind: 'port_ready',
      target: '43211',
      deadlineAt: watchNow + 10,
    });
    await new Promise((r) => setTimeout(r, 40));
    watches.dispose();

    // 4. ExternalSessionService session lifecycle + external approval audit
    toggleExternalHarness('antigravity', true, { homeDir });
    let resolvedOutcome: string | undefined;
    const mockAcpDriver: ExternalHarnessDriver = {
      transport: 'acp',
      inspect: async () => ({
        available: true,
        status: 'ready',
        loadSupported: false,
      }),
      open: async (opts) => {
        return {
          nativeSessionId: 'native-ext-1',
          resumable: false,
          handle: {
            pid: 4321,
            prompt: async () => {
              await new Promise<void>((resolve) => {
                opts.onEvent({
                  type: 'approval_requested',
                  requestId: 'req-ext-1',
                  toolCallId: 'tool-1',
                  toolTitle: 'Run dangerous tool',
                  options: [{ optionId: 'allow_once', label: 'Allow', kind: 'allow_once' }],
                  respond: (d) => {
                    resolvedOutcome = d.outcome;
                    resolve();
                  },
                });
              });
              return { stopReason: 'completed' };
            },
            cancel: async () => {},
            close: async () => {},
          },
        };
      },
    };
    const external = new ExternalSessionService({
      homeDir,
      isWorkspaceTrusted: () => true,
      drivers: { acp: mockAcpDriver },
      eventLogger: hub.forDomain('host.external'),
    });
    const extSnap = await external.openSession({
      workspaceRoot: repoDir,
      harnessId: 'antigravity',
      title: 'External audit test',
    });
    const promptDone = external.promptSession({
      sessionId: extSnap.session.id,
      text: 'Please run tool',
    });
    // Wait until approval_requested is registered on the live slot
    let pendingApprovalId: string | undefined;
    for (let i = 0; i < 40 && !pendingApprovalId; i++) {
      pendingApprovalId = external.getSnapshot(extSnap.session.id).approvals[0]?.approvalId;
      if (!pendingApprovalId) await new Promise((r) => setTimeout(r, 15));
    }
    expect(pendingApprovalId).toBeDefined();
    await external.approveSession({
      sessionId: extSnap.session.id,
      approvalId: pendingApprovalId!,
      optionId: 'allow_once',
    });
    await promptDone;
    expect(resolvedOutcome).toBe('selected');
    await external.closeSession(extSnap.session.id);
    await external.dispose();

    // 5. MCP approval audit & McpServerManager failure logging
    const approvalStore = new McpServerApprovalStore({
      homeDir,
      projectRoot: repoDir,
      eventLogger: hub.forDomain('host.mcp'),
    });
    const authorizer = createApprovedStartAuthorizer({
      store: approvalStore,
      entries: new Map([
        ['demo-mcp', { source: 'project', config: { command: 'node', args: ['-v'] } }],
      ]),
      fallback: async () => 'allow_once',
      eventLogger: hub.forDomain('host.mcp'),
      sessionId: 'sess-mcp',
    });
    const mcpManager = new McpServerManager({
      authorizer,
      eventLogger: hub.forDomain('host.mcp'),
      sessionId: 'sess-mcp',
    });
    await mcpManager.startupAll({
      'demo-mcp': {
        command: 'node',
        args: ['-e', 'process.exit(1)'],
      },
    });
    await mcpManager.teardown();

    // Verify persisted JSONL events across all domains!
    const kapibalaDir = path.join(homeDir, '.kapibala');
    const allEvents = await queryLogEvents(kapibalaDir, { limit: 200 });
    const domainsSeen = new Set(allEvents.map((e) => e.domain));
    expect(domainsSeen.has('host.worktree')).toBe(true);
    expect(domainsSeen.has('host.checkpoint')).toBe(true);
    expect(domainsSeen.has('host.watch')).toBe(true);
    expect(domainsSeen.has('host.external')).toBe(true);
    expect(domainsSeen.has('host.mcp')).toBe(true);

    // Check specific operation events
    const eventNames = new Set(allEvents.map((e) => e.event));
    expect(eventNames.has('worktree.created')).toBe(true);
    expect(eventNames.has('worktree.removed')).toBe(true);
    expect(eventNames.has('checkpoint.captured')).toBe(true);
    expect(eventNames.has('checkpoint.restored')).toBe(true);
    expect(eventNames.has('checkpoint.slow_disk_tripped')).toBe(true);
    expect(eventNames.has('watch.armed')).toBe(true);
    expect(eventNames.has('watch.cancelled')).toBe(true);
    expect(eventNames.has('watch.cooldown_suppressed')).toBe(true);
    expect(eventNames.has('external.session_opened')).toBe(true);
    expect(eventNames.has('external.session_closed')).toBe(true);

    // Check audit channel specifically for external approval and MCP approval
    const auditEvents = await hub.query({ channel: 'audit', limit: 50 });
    const auditNames = new Set(auditEvents.map((e) => e.event));
    expect(auditNames.has('external.approval_decided')).toBe(true);
    expect(auditNames.has('mcp.approval_decided')).toBe(true);

    // Verify diagnostic bundle contains zero raw repo paths or secrets
    const bundle = await hub.buildDiagnosticBundle({ appVersion: '0.1.7-test' });
    expect(bundle.appVersion).toBe('0.1.7-test');
    expect(bundle.stats.auditEventCount).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(bundle)).not.toContain(repoDir);
  });
});
