import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { AgentSession, ApprovalRequest } from '@kiturone/kapibala';
import { LocalClient } from '@kiturone/kapibala-host/client';
import { loadSettings, trustProject } from '@kiturone/kapibala-host/internal';
import {
  type ApprovalPrompt,
  DEFAULT_LIMITS,
  PROTOCOL_VERSION,
  SERVER_CAPABILITIES,
} from '@kiturone/kapibala-host/protocol';
import { createStdioTransport } from '@kiturone/kapibala-host/transport';
import { afterEach, describe, expect, it } from 'vitest';
import { contextCommand } from '../src/commands/context.js';
import type { CommandContext } from '../src/commands/dispatcher.js';
import { logsCommand } from '../src/commands/logs.js';
import { statusCommand } from '../src/commands/status.js';
import { CliInputCoordinator } from '../src/input-coordinator.js';
import { runInteractiveHost } from '../src/interactive-host.js';
import { describeApproval } from '../src/local-host/approval-description.js';
import { RpcApprovalChannel } from '../src/local-host/approval.js';
import { LocalHostServer } from '../src/local-host/server.js';
import type { SessionResources } from '../src/local-host/types.js';
import { CliApprovalChannel, CliQuestionChannel } from '../src/ui/approval.js';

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

/** 构造真实有效 PNG 头 + 超过 1 MiB 的原始像素负载（Base64 > 1.4M 字符），用于验证 Wire 1 MiB 帧限下的分片收发。 */
function createOversizedValidPngBuffer(targetBytes = 1_100_000): Buffer {
  // 8-byte PNG signature + IHDR chunk (1x1 RGBA) + huge padding IDAT + IEND
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.from([
    0x00,
    0x00,
    0x00,
    0x0d, // length 13
    0x49,
    0x48,
    0x44,
    0x52, // IHDR
    0x00,
    0x00,
    0x00,
    0x10, // width 16
    0x00,
    0x00,
    0x00,
    0x10, // height 16
    0x08,
    0x06,
    0x00,
    0x00,
    0x00,
    0x1f,
    0xf3,
    0xff,
    0x61, // crc
  ]);
  const payloadLen = Math.max(1024, targetBytes - signature.length - ihdr.length - 12);
  const body = Buffer.alloc(payloadLen, 0x41);
  const iend = Buffer.from([
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
  return Buffer.concat([signature, ihdr, body, iend]);
}

async function connectTestClient(server: LocalHostServer, capabilities: string[]) {
  const c2s = new PassThrough();
  const s2c = new PassThrough();
  const clientTransport = createStdioTransport(s2c, c2s);
  const serverTransport = createStdioTransport(c2s, s2c);
  const acceptTask = server.accept(serverTransport);
  const client = await LocalClient.connect(clientTransport, {
    protocolVersion: PROTOCOL_VERSION,
    clientName: 'plan-c-test',
    capabilities,
  });
  return {
    client,
    close: async () => {
      await client.close();
      c2s.end();
      s2c.end();
      await acceptTask.catch(() => {});
    },
  };
}

describe('Plan C Track 2 CLI & Wire remediation regression suite', () => {
  it('CliInputCoordinator.approve renders batchItems + suggestedRule and parses p (allow_project) and g (allow_global)', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let rendered = '';
    output.on('data', (chunk) => {
      rendered += String(chunk);
    });
    const coordinator = new CliInputCoordinator({
      input,
      output,
      interactive: true,
      terminal: false,
    });

    const batchReq: ApprovalRequest = {
      toolName: 'write_file',
      capabilities: ['fs:write'],
      input: { path: 'src/a.ts' },
      rootDir: '/repo',
      sessionAllowed: true,
      projectRuleAllowed: true,
      suggestedRule: { action: 'write_file', resource: 'src/**', maxClass: 'workspace-write' },
      batchItems: [
        {
          id: 'b1',
          toolName: 'write_file',
          summary: 'write_file src/a.ts',
          impact: { writes: ['src/a.ts'], network: false },
        },
        {
          id: 'b2',
          toolName: 'write_file',
          summary: 'write_file src/b.ts',
          impact: { writes: ['src/b.ts'], network: false },
        },
      ],
    };

    const pProject = coordinator.approve(batchReq);
    await new Promise((r) => setTimeout(r, 10));
    input.write('p\n');
    expect(await pProject).toBe('allow_project');
    expect(rendered).toContain('批次合并 (2 项同类请求)');
    expect(rendered).toContain('write_file src/b.ts');
    expect(rendered).toContain('记住规则预览: write_file (src/**)');
    expect(rendered).toContain('[p] 当前项目允许');
    expect(rendered).toContain('[g] 全局允许');

    const pGlobal = coordinator.approve({ ...batchReq, projectRuleAllowed: false });
    await new Promise((r) => setTimeout(r, 10));
    input.write('g\n');
    expect(await pGlobal).toBe('allow_global');

    // When projectRuleAllowed is false, 'p' must fail closed to deny_once
    const pDenied = coordinator.approve({ ...batchReq, projectRuleAllowed: false });
    await new Promise((r) => setTimeout(r, 10));
    input.write('p\n');
    expect(await pDenied).toBe('deny_once');

    coordinator.close();
  });

  it('CliInputCoordinator.askStructuredQuestion warns and re-prompts on out-of-range numeric input', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let rendered = '';
    output.on('data', (chunk) => {
      rendered += String(chunk);
    });
    const coordinator = new CliInputCoordinator({
      input,
      output,
      interactive: true,
      terminal: false,
    });

    const pending = coordinator.askStructuredQuestion({
      requestId: 'req-oor',
      questions: [
        {
          id: 'env',
          question: '选择环境？',
          options: [{ label: 'Dev' }, { label: 'Prod' }],
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 10));
    input.write('99\n');
    await new Promise((r) => setTimeout(r, 10));
    input.write('2\n');

    const res = await pending;
    expect(rendered).toContain('超出范围');
    expect(res).toEqual({
      status: 'answered',
      answers: { env: { selectedLabels: ['Prod'] } },
    });
    coordinator.close();
  });

  it('runInteractiveHost unbinds questionChannel in finally on exit', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const coordinator = new CliInputCoordinator({
      input,
      output,
      interactive: true,
      terminal: false,
    });
    const approvalChannel = new CliApprovalChannel();
    const questionChannel = new CliQuestionChannel();

    const mockSession = {
      conversationId: 'conv-host-unbind',
      workspaceRoot: '/repo',
      isBusy: () => false,
      getSkills: () => ({ skills: [] }),
      destroy: async () => {},
    } as unknown as AgentSession;

    const hostPromise = runInteractiveHost({
      session: mockSession,
      input: coordinator,
      dispatcher: {
        getDefinitions: () => [],
        dispatch: async () => true,
      } as never,
      context: {
        session: mockSession,
        settings: {} as never,
        onModelSwitched: () => {},
        onExit: () => {},
      },
      rendererFactory: () => ({
        render: () => {},
        finish: () => {},
        toggleDetail: () => {},
        invalidateAnchor: () => {},
      }),
      approvalChannel,
      questionChannel,
    });

    await new Promise((r) => setTimeout(r, 10));
    coordinator.close();
    await hostPromise;

    const afterExit = await questionChannel.handle({
      requestId: 'after-exit',
      questions: [{ id: 'q1', question: 'Still bound?', options: [{ label: 'Yes' }] }],
    });
    expect(afterExit).toEqual({ status: 'unavailable', answers: {} });
  });

  it('RpcApprovalChannel validates all batchItems, redacts/clamps suggestedRule & impact, and exposes batched summaries to legacy clients', async () => {
    const receivedPrompts: ApprovalPrompt[] = [];
    const identity = () => ({
      sessionId: 's1',
      streamEpoch: 'e1',
      controlEpoch: 'c1',
      runId: 'r1',
    });

    // 1. Tainted second batch item fails closed!
    const channelFailClosed = new RpcApprovalChannel({
      identity,
      describe: (req) => describeApproval(req),
      includePermissionRules: () => true,
      request: async (prompt) => {
        receivedPrompts.push(prompt);
        return { choice: 'allow_once' };
      },
    });
    const taintedChoice = await channelFailClosed.requestApproval({
      toolName: 'write_file',
      capabilities: ['fs:write'],
      input: { path: 'src/ok.ts' },
      rootDir: '/repo',
      sessionAllowed: true,
      batchItems: [
        {
          id: '1',
          toolName: 'write_file',
          summary: 'write_file src/ok.ts',
          impact: { writes: ['src/ok.ts'], network: false },
        },
        {
          id: '2',
          toolName: 'write_file',
          summary: 'write_file Authorization: Bearer secret',
          impact: { writes: ['src/bad.ts'], network: false },
        },
      ],
    });
    expect(taintedChoice).toBe('cancel');
    expect(receivedPrompts).toHaveLength(0);

    // 2. Legacy client (!allowPermissionRules) receives all batch summaries inside prompt.target
    const legacyChannel = new RpcApprovalChannel({
      identity,
      describe: (req) => describeApproval(req),
      includePermissionRules: () => false,
      request: async (prompt) => {
        receivedPrompts.push(prompt);
        return { choice: 'allow_once' };
      },
    });
    const legacyChoice = await legacyChannel.requestApproval({
      toolName: 'write_file',
      capabilities: ['fs:write'],
      input: { path: 'src/a.ts' },
      rootDir: '/repo',
      sessionAllowed: true,
      batchItems: [
        {
          id: '1',
          toolName: 'write_file',
          summary: 'write_file src/a.ts',
          impact: { writes: ['src/a.ts'], network: false },
        },
        {
          id: '2',
          toolName: 'write_file',
          summary: 'write_file src/b.ts',
          impact: { writes: ['src/b.ts'], network: false },
        },
      ],
    });
    expect(legacyChoice).toBe('allow_once');
    expect(receivedPrompts[0]?.batchItems).toBeUndefined();
    expect(receivedPrompts[0]?.target).toContain('write_file src/a.ts');
    expect(receivedPrompts[0]?.target).toContain('write_file src/b.ts');

    // 3. Modern client clamps impact.writes <= 64 and omits overly long suggestedRule
    receivedPrompts.length = 0;
    const modernChannel = new RpcApprovalChannel({
      identity,
      describe: (req) => describeApproval(req),
      includePermissionRules: () => true,
      request: async (prompt) => {
        receivedPrompts.push(prompt);
        return { choice: 'allow_once' };
      },
    });
    await modernChannel.requestApproval({
      toolName: 'write_file',
      capabilities: ['fs:write'],
      input: { path: 'src/a.ts' },
      rootDir: '/repo',
      sessionAllowed: true,
      suggestedRule: {
        action: 'write_file',
        resource: 'a'.repeat(600),
        maxClass: 'workspace-write',
      },
      impact: {
        writes: Array.from({ length: 80 }, (_, i) => `src/f-${i}.ts`),
        network: false,
      },
    });
    expect(receivedPrompts[0]?.suggestedRule).toBeUndefined();
    expect(receivedPrompts[0]?.impact?.writes).toHaveLength(64);
  });

  it('transfers >1 MiB PNG via chunked media/stageBlob & media/readBlob under 1 MiB maxFrameBytes and enforces permission/hook controller authorization', async () => {
    const homeDir = makeTempDir('kpbl-wire-chunk-home-');
    const projectRoot = makeTempDir('kpbl-wire-chunk-proj-');
    const worktreeDir = makeTempDir('kpbl-wire-chunk-wt-');
    trustProject(loadSettings({ homeDir }).settings, projectRoot, { homeDir });
    fs.mkdirSync(path.join(projectRoot, '.kapibala'), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, '.kapibala', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: { Stop: [{ id: 'proj-hook-1', command: 'echo ok' }] },
      }),
      'utf8',
    );

    const server = new LocalHostServer({
      homeDir,
      create: async (): Promise<SessionResources> => ({
        conversationId: 'conv-wt-auth',
        history: () => [],
        run: async function* () {},
        dispose: async () => {},
        worktree: () => ({
          id: 'wt-1',
          projectRoot,
          worktreePath: worktreeDir,
          branch: 'feat/test',
          baseRef: 'main',
          baseCommit: '1234567890abcdef',
          createdAt: Date.now(),
        }),
      }),
    });

    const controllerConn = await connectTestClient(server, [...SERVER_CAPABILITIES]);
    const observerConn = await connectTestClient(server, [...SERVER_CAPABILITIES]);
    try {
      // 1. Chunked > 1 MiB PNG upload & download under default 1 MiB maxFrameBytes!
      const pngBytes = createOversizedValidPngBuffer(1_100_000);
      const base64 = pngBytes.toString('base64');
      expect(base64.length).toBeGreaterThan(DEFAULT_LIMITS.maxFrameBytes);

      const staged = await controllerConn.client.stageBlob({
        base64,
        name: 'big.png',
      });
      expect(staged.mediaType).toBe('image/png');
      expect(staged.byteLength).toBe(pngBytes.byteLength);

      const readBack = await controllerConn.client.readBlob({
        blobSha256: staged.blobSha256,
        mediaType: staged.mediaType,
      });
      expect(readBack).toBe(`data:image/png;base64,${base64}`);

      // 2. Session-scoped authorization for permissions/* and hooks/* + projectRoot resolution on worktree
      const created = await controllerConn.client.call('session/create', {
        workspaceRoot: worktreeDir,
      });
      const attachedCtrl = await controllerConn.client.call('session/attach', {
        sessionId: created.sessionId,
        mode: 'control',
      });

      // Unsubscribed observer cannot list session permissions/hooks
      await expect(
        observerConn.client.listPermissions({ sessionId: created.sessionId }),
      ).rejects.toThrow();
      await expect(
        observerConn.client.listHooks({ sessionId: created.sessionId }),
      ).rejects.toThrow();

      // Relative workspaceRoot is rejected
      await expect(
        controllerConn.client.listPermissions({ workspaceRoot: 'relative/path' }),
      ).rejects.toThrow();

      // Subscribed observe-only client CAN list, CANNOT mutate
      await observerConn.client.call('session/attach', {
        sessionId: created.sessionId,
        mode: 'observe',
      });
      const hooksSnap = await observerConn.client.listHooks({ sessionId: created.sessionId });
      // Resolved via entry.projectRoot (not worktreeDir!)
      expect(hooksSnap.projectHooks.map((h) => h.id)).toContain('proj-hook-1');

      await expect(
        observerConn.client.toggleHook({
          sessionId: created.sessionId,
          hookId: 'proj-hook-1',
          enabled: false,
        }),
      ).rejects.toThrow();
      await expect(
        observerConn.client.upsertPermission({
          scope: 'global',
          sessionId: created.sessionId,
          rule: {
            action: 'write_file',
            resource: 'src/**',
            effect: 'allow',
            maxClass: 'workspace-write',
          },
        }),
      ).rejects.toThrow();

      // Controller with valid epochs CAN mutate via LocalClient convenience helpers
      const toggled = await controllerConn.client.toggleHook({
        sessionId: created.sessionId,
        streamEpoch: attachedCtrl.streamEpoch,
        controlEpoch: attachedCtrl.controlEpoch,
        hookId: 'proj-hook-1',
        enabled: false,
      });
      expect(toggled.projectHooks[0]?.enabled).toBe(false);

      const upserted = await controllerConn.client.upsertPermission({
        scope: 'global',
        sessionId: created.sessionId,
        streamEpoch: attachedCtrl.streamEpoch,
        controlEpoch: attachedCtrl.controlEpoch,
        rule: {
          action: 'write_file',
          resource: 'src/**',
          effect: 'allow',
          maxClass: 'workspace-write',
        },
      });
      expect(upserted.globalRules).toHaveLength(1);
    } finally {
      await observerConn.close();
      await controllerConn.close();
      await server.shutdown();
    }
  });

  it('/logs, /status respect ctx.homeDir and /context counts image tokens and guards inputBudget <= 0', () => {
    const homeDir = makeTempDir('kpbl-cmd-home-');
    const logs: string[] = [];
    const output = {
      write: (s: string) => logs.push(s),
      log: (s: string) => logs.push(s),
      error: (s: string) => logs.push(`ERR:${s}`),
    };

    const mockSession = {
      conversationId: 'conv-cmd-test',
      workspaceRoot: '/repo',
      getMode: () => 'Approval',
      getActiveProfile: () => ({
        id: 'mock',
        name: 'Mock',
        modelName: 'mock',
        contextWindow: 1000,
        maxOutputTokens: 1000,
      }),
      getContextSnapshot: () => ({
        modelId: 'mock',
        dynamicKnown: true,
        stale: false,
        budget: {
          contextWindow: 1000,
          outputReserve: 1000,
          safetyReserve: 0,
          inputBudget: 0,
          trigger: 0,
          target: 0,
          estimatedWindow: false,
        },
        estimate: {
          total: 120,
          system: 20,
          tools: 10,
          history: 80,
          overhead: 10,
          source: 'estimated',
        },
        summaryTokens: 0,
        protectedMessageIds: [],
        rawMessageCount: 1,
        projectedMessageCount: 1,
        checkpointId: undefined,
        summaryCount: 0,
        prunedResults: 0,
        persistence: 'persisted',
        automaticSummaryPaused: false,
        consecutiveFailures: 0,
      }),
      getContextHistory: () => [
        {
          id: 'u1',
          role: 'user',
          content: [
            {
              type: 'image',
              mediaType: 'image/png',
              blobSha256: 'a'.repeat(64),
              byteLength: 4096,
              width: 512,
              height: 512,
            },
          ],
        },
      ],
      getStats: () => ({
        conversationId: 'conv-cmd-test',
        activeModel: 'mock',
        totalTurns: 1,
        loadedToolsCount: 0,
        totalTokens: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        costAvailable: false,
        contextUsage: { limitTokens: 1000, estimatedLimit: false, estimatedUsage: true },
      }),
      getPermissionRules: () => [],
      tools: { list: () => [], get: () => undefined },
    } as unknown as AgentSession;

    const ctx: CommandContext = {
      session: mockSession,
      settings: {} as never,
      homeDir,
      output,
      onModelSwitched: () => {},
      onExit: () => {},
    };

    statusCommand([], ctx);
    expect(logs.join('\n')).toContain(path.join(homeDir, '.kapibala', 'logs'));

    logs.length = 0;
    logsCommand([], ctx);
    expect(logs.join('\n')).toContain('暂无符合筛选条件的运行或审计日志');

    logs.length = 0;
    const origIsTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      contextCommand([], ctx);
    } finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: origIsTTY, configurable: true });
    }
    const ctxText = logs.join('\n');
    expect(ctxText).not.toContain('NaN');
    expect(ctxText).not.toContain('Infinity');
    expect(ctxText).toMatch(/用户 [1-9]\d*/);
  });
});
