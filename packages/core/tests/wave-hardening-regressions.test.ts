import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyShellCommandClass } from '../src/capabilities/shell/command-class.js';
import { assessScriptTrust } from '../src/capabilities/shell/script-trust.js';
import {
  AgentLoop,
  AgentRuntime,
  ContextOverflowError,
  FileLogSink,
  HookRegistry,
  type LogEvent,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
  PathSandbox,
  SessionStore,
  ToolExecutor,
  ToolRegistry,
  WorkspaceLeaseCoordinator,
  defineTool,
  matchPermissionRuleResource,
} from '../src/index.js';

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

describe('Wave 1: Shell deny bypass, dash parity, and glob ReDoS', () => {
  it('blocks wrapped destructive commands against deny rules', () => {
    const wrappedCommands = [
      'env -u HOME rm -rf /',
      'env -C /tmp rm -rf /',
      'env --unset HOME --chdir /tmp FOO=1 rm -rf /',
      'exec rm -rf /',
      'exec -a fake rm -rf /',
      'nohup rm -rf /',
      'nice -n 5 rm -rf /',
      'timeout 10 rm -rf /',
      'timeout -s KILL 5s rm -rf /',
      'stdbuf -o 0 rm -rf /',
      'ionice -c 3 rm -rf /',
      'sudo -u root rm -rf /',
      'doas -u root rm -rf /',
      'builtin rm -rf /',
    ];

    for (const command of wrappedCommands) {
      expect(
        matchPermissionRuleResource('run_command', 'rm -rf *', { command }, false),
        `expected "${command}" to match deny rule "rm -rf *"`,
      ).toBe(true);
    }

    // 外层包装器自身的 deny 规则也应同时命中
    expect(
      matchPermissionRuleResource(
        'run_command',
        'sudo *',
        { command: 'sudo -u root rm -rf /' },
        false,
      ),
    ).toBe(true);
  });

  it('keeps dash interpreter parity between command-class and script-trust', () => {
    const repo = makeTempDir('kpbl-dash-parity-');
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repo,
      stdio: 'ignore',
    });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });

    const cleanScript = path.join(repo, 'clean.sh');
    const dirtyScript = path.join(repo, 'dirty.sh');
    fs.writeFileSync(cleanScript, '#!/bin/dash\necho ok\n', 'utf8');
    execFileSync('git', ['add', 'clean.sh'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(dirtyScript, '#!/bin/dash\necho dirty\n', 'utf8');

    const cleanTrust = assessScriptTrust('dash -u clean.sh', repo, repo);
    expect(cleanTrust).toBe('clean');
    expect(
      classifyShellCommandClass(
        { command: 'dash -u clean.sh', interpreter: 'sh', cwd: repo, scriptTrust: cleanTrust },
        repo,
      ),
    ).toBe('workspace-write');

    const dirtyTrust = assessScriptTrust('dash -u dirty.sh', repo, repo);
    expect(dirtyTrust).toBe('dirty');
    expect(
      classifyShellCommandClass(
        { command: 'dash -u dirty.sh', interpreter: 'sh', cwd: repo, scriptTrust: dirtyTrust },
        repo,
      ),
    ).toBe('unknown');
  });

  it('collapses repeated ** segments in workspace globs without ReDoS', () => {
    const pathologicalPattern = `src/${'**/'.repeat(25)}*.ts`;
    const nonMatchingPath = `src/${'a/'.repeat(30)}file.js`;

    const start = Date.now();
    const matched = matchPermissionRuleResource(
      'write_file',
      pathologicalPattern,
      { path: nonMatchingPath },
      true,
    );
    const elapsed = Date.now() - start;

    expect(matched).toBe(false);
    expect(elapsed).toBeLessThan(100);
    expect(
      matchPermissionRuleResource(
        'write_file',
        pathologicalPattern,
        { path: 'src/a/b/c/file.ts' },
        true,
      ),
    ).toBe(true);
  });
});

describe('Wave 2: SessionStore TOCTOU, AgentRuntime races, and AgentLoop multi-step overflow', () => {
  it('serializes concurrent SessionStore.createBranch calls without poisoning the queue', async () => {
    const dir = makeTempDir('kpbl-store-toctou-');
    const filePath = path.join(dir, 'session.jsonl');
    const store = await SessionStore.create(filePath, {
      conversationId: 'conv-toctou',
      projectRoot: dir,
      initialCwd: dir,
    });
    const records = await store.readRecords();
    const baseId = records[0]!.recordId;

    const results = await Promise.allSettled([
      store.createBranch('feat', baseId),
      store.createBranch('feat', baseId),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain(
      'Branch already exists',
    );

    // 校验失败不应毒化队列：后续合法写入必须正常成功
    await expect(
      store.append({
        role: 'user',
        content: [{ type: 'text', text: 'still healthy' }],
      }),
    ).resolves.toBeUndefined();
  });

  it('sets slotReleased=true on rollbackPreparedResume and prevents double outbox enqueue on cancel/finish race', async () => {
    const dir = makeTempDir('kpbl-runtime-race-');
    const leaseCoordinator = new WorkspaceLeaseCoordinator();
    let releaseRunner!: () => void;
    const runnerStarted = new Promise<void>((resolve) => {
      releaseRunner = resolve;
    });
    let allowFinish!: () => void;
    const finishGate = new Promise<void>((resolve) => {
      allowFinish = resolve;
    });

    const runtime = new AgentRuntime({
      runner: async (_record, _signal, ctx) => {
        ctx.onSessionCreated?.('detached-sess-1');
        releaseRunner();
        await finishGate;
        return { summary: 'done', sessionId: 'detached-sess-1' };
      },
      resumer: async () => ({ summary: 'resumed' }),
    });

    const enqueueSpy = vi.spyOn(runtime.getOutbox(), 'enqueueFromTask');
    const receipt = await runtime.prepareSpawn(
      {
        leaseCoordinator,
        sessionId: 'parent-1',
        branchId: 'main',
        runId: 'run-1',
        toolCallId: 'tc-1',
        depth: 0,
        workspaceRoot: dir,
        executionCwd: dir,
      },
      {
        description: 'detached worker',
        prompt: 'do work',
        mode: 'detached',
      },
    );

    await runtime.activateSpawn(receipt.agentId);
    await runnerStarted;

    // 触发 cancelTask 与 runner 完成竞态
    const cancelPromise = runtime.cancelTask(receipt.agentId, 'user cancelled');
    allowFinish();
    await cancelPromise;

    const notifications = runtime
      .getOutbox()
      .getPendingNotifications()
      .filter((n) => n.agentId === receipt.agentId);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(notifications).toHaveLength(1);
    expect(runtime.getTask(receipt.agentId)?.status).toBe('cancelled');

    // 续聊回滚必须把 slotReleased 置为 true，避免容量泄漏或二次释放
    await runtime.prepareResume({ agentId: receipt.agentId, prompt: 'continue' });
    await runtime.rollbackPreparedResume(receipt.agentId);
    expect(runtime.getTask(receipt.agentId)?.slotReleased).toBe(true);

    // 回滚后应仍可正常再次 prepareResume
    await expect(
      runtime.prepareResume({ agentId: receipt.agentId, prompt: 'continue again' }),
    ).resolves.toMatchObject({ agentId: receipt.agentId, status: 'accepted' });
    await runtime.rollbackPreparedResume(receipt.agentId);
    await runtime.close();
  });

  it('resets overflowRetried per step in AgentLoop so multi-step runs can recover on every step', async () => {
    const dir = makeTempDir('kpbl-loop-overflow-');
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: 'ping',
        description: 'ping tool',
        metadata: { source: 'builtin', permissions: ['fs:read'] },
        parameters: { type: 'object', properties: {} },
        execute: async () => 'pong',
      }),
    );

    let callCount = 0;
    const provider: ModelProvider = {
      name: 'mock',
      async *create(_request: ModelRequest): AsyncIterable<ModelEvent> {
        callCount++;
        // 第 1 步首次溢出，压缩后成功发起工具调用；第 2 步再次溢出，压缩后正常收尾
        if (callCount === 1 || callCount === 3) {
          throw new ContextOverflowError(400, { message: 'prompt too long', stage: 'request' });
        }
        if (callCount === 2) {
          yield { type: 'tool_call_start', id: 'call-1', name: 'ping' };
          yield { type: 'tool_call_finish', id: 'call-1', name: 'ping', input: {} };
          yield { type: 'message_stop', finishReason: 'tool_calls' };
          return;
        }
        yield { type: 'text_delta', text: 'all done' };
        yield { type: 'message_stop', finishReason: 'stop' };
      },
      assembleToolResults: (results) => [{ role: 'tool', content: results, timestamp: Date.now() }],
    };

    let generation = 0;
    let overflowCalls = 0;
    const hooks = new HookRegistry();
    const executor = new ToolExecutor({
      tools: registry,
      hooks,
      workspaceRoot: dir,
      executionCwd: dir,
      sandbox: new PathSandbox({ workspaceRoot: dir }),
      rootDir: dir,
    });

    const loop = new AgentLoop({
      provider,
      executor,
      tools: registry,
      hooks,
      projectionGeneration: () => generation,
      estimateRequest: (req) => JSON.stringify(req.messages).length,
      prepareRequest: (request, _history, reason) =>
        (async function* () {
          yield* [];
          if (reason === 'overflow') {
            overflowCalls++;
            generation++;
            return {
              ...request,
              messages: [{ role: 'user', content: [{ type: 'text', text: `s${generation}` }] }],
            };
          }
          return request;
        })(),
    });

    const history = [
      {
        id: 'u1',
        role: 'user' as const,
        content: [{ type: 'text' as const, text: 'a very long initial user prompt message' }],
      },
    ];
    const events = [];
    for await (const event of loop.run(history)) {
      events.push(event);
    }

    expect(overflowCalls).toBe(2);
    expect(events.some((e) => e.type === 'text_delta' && e.text === 'all done')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });
});

describe('Wave 3: FileLogSink >999 sequence rotation', () => {
  it('rotates cleanly past file sequence 999 to 1000 and 1001', async () => {
    const dir = makeTempDir('kpbl-log-1000-');
    const date = '2026-09-25';
    fs.writeFileSync(path.join(dir, `operation-${date}-999.jsonl`), `${'x'.repeat(250)}\n`, 'utf8');

    const sink = new FileLogSink({ directory: dir, prefix: 'operation', maxBytes: 220 });
    const makeEvent = (id: string): LogEvent => ({
      schemaVersion: 1,
      timestamp: `${date}T00:00:00.000Z`,
      level: 'info',
      channel: 'operation',
      event: 'tool.finished',
      sessionId: 's1',
      operationId: id,
      fields: { status: 'ok' },
    });

    await sink.write(makeEvent('op-1000'));
    await sink.write(makeEvent('op-1001'));

    const files = fs.readdirSync(dir).sort();
    expect(files).toContain(`operation-${date}-1000.jsonl`);
    expect(files).toContain(`operation-${date}-1001.jsonl`);
    expect(sink.getUsageBytes()).toBeGreaterThan(250);
  });
});
