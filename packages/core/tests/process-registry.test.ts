import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentSession,
  BACKGROUND_PROCESS_HANDLE_PATTERN,
  type BackgroundProcessHandle,
  ChildProcessRegistry,
  type LogEvent,
  type ModelEvent,
  type ModelProfile,
  type ModelProvider,
  StructuredLogger,
  createRunCommandTool,
  detectShell,
  processKillTool,
  processOutputTool,
} from '../src/index.js';

const testProfile: ModelProfile = {
  id: 'mock-proc',
  name: 'Mock Proc',
  provider: 'openai-compatible',
  modelName: 'mock-proc',
  contextWindow: 32_000,
  maxOutputTokens: 1_024,
  baseURL: 'http://localhost',
  apiKeyEnv: 'MOCK_KEY',
  apiKey: 'test-key',
};

function makeScriptedProvider(turns: Array<() => ModelEvent[]>): ModelProvider {
  let index = 0;
  return {
    name: 'mock-proc',
    assembleToolResults(results) {
      return [{ role: 'tool', content: results }];
    },
    async *create() {
      const factory = turns[Math.min(index, turns.length - 1)]!;
      index++;
      for (const event of factory()) yield event;
    },
  };
}

describe('Core M6.2 ChildProcessRegistry & background shell tools', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = 'kpbl-m6-proc-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('spawns opaque proc_<8hex> handles, streams logs, enforces max-4 concurrent cap, and caps log file size', async () => {
    const logDir = makeTempDir('kpbl-proc-logs-');
    const events: LogEvent[] = [];
    const logger = new StructuredLogger({
      operationSink: {
        async write(ev) {
          events.push(ev);
        },
      },
      auditSink: { async write() {} },
    });

    const registry = new ChildProcessRegistry({
      logDir,
      logLimitBytes: 256,
      eventLogger: logger,
      sessionId: 'sess-proc-test',
    });

    try {
      // 1. Spawn a short-lived process that outputs > 256 bytes + secret token
      const shortHandle = registry.spawn({
        command: 'node spam',
        cwd: logDir,
        executable: process.execPath,
        args: [
          '-e',
          'console.log("Authorization: Bearer sk-secret123456"); console.log("X".repeat(512));',
        ],
        env: { PATH: process.env.PATH },
      });
      expect(shortHandle.handleId).toMatch(BACKGROUND_PROCESS_HANDLE_PATTERN);
      expect(shortHandle.status).toBe('running');

      const exited = await new Promise<typeof shortHandle>((resolve) => {
        registry.onExit(shortHandle.handleId, resolve);
      });
      expect(exited.status).toBe('exited');
      expect(exited.exitCode).toBe(0);

      const out = registry.readOutput(shortHandle.handleId, { tailLines: 20 });
      expect(out.status).toBe('exited');
      expect(out.exitCode).toBe(0);
      expect(out.output).toContain('[REDACTED]');
      expect(out.output).not.toContain('sk-secret123456');
      expect(out.truncated).toBe(true);

      // Verify core.process logging
      expect(
        events.some(
          (e) =>
            e.domain === 'core.process' &&
            e.event === 'process.background_spawned' &&
            e.fields.handleId === shortHandle.handleId,
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.domain === 'core.process' &&
            e.event === 'process.background_exited' &&
            e.fields.handleId === shortHandle.handleId &&
            e.fields.exitCode === 0,
        ),
      ).toBe(true);

      // 2. Enforce max 4 concurrent running processes
      const sleepers: BackgroundProcessHandle[] = [];
      for (let i = 0; i < 4; i++) {
        sleepers.push(
          registry.spawn({
            command: `sleep-${i}`,
            cwd: logDir,
            executable: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 30000)'],
            env: { PATH: process.env.PATH },
          }),
        );
      }

      expect(() =>
        registry.spawn({
          command: 'sleep-5th',
          cwd: logDir,
          executable: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 30000)'],
          env: { PATH: process.env.PATH },
        }),
      ).toThrow(/4/);

      // 3. Kill one handle cleanly and confirm status transitions to 'killed'
      const killed = await registry.kill(sleepers[0]!.handleId);
      expect(killed.status).toBe('killed');
      expect(
        events.some(
          (e) =>
            e.domain === 'core.process' &&
            e.event === 'process.background_killed' &&
            e.fields.handleId === sleepers[0]!.handleId,
        ),
      ).toBe(true);
    } finally {
      await registry.destroyAll();
    }
  });

  it('run_command(run_in_background), process_output, process_kill, and AgentSession.destroy() cleanup work end-to-end', async () => {
    const root = makeTempDir('kpbl-session-bg-');
    const resultsRoot = makeTempDir('kpbl-results-bg-');
    const shellEnv = detectShell({ preference: 'auto', cwd: root });

    let capturedHandleId = '';
    const provider = makeScriptedProvider([
      () => [
        {
          type: 'tool_call_finish',
          id: 'call-bg-start',
          name: 'run_command',
          input: {
            command: `"${process.execPath.replaceAll('\\', '/')}" -e "console.log('bg-ready'); setTimeout(() => {}, 30000)"`,
            run_in_background: true,
          },
        },
        { type: 'message_stop', finishReason: 'tool_calls' },
      ],
      () => [
        {
          type: 'tool_call_finish',
          id: 'call-bg-bad-pid',
          name: 'process_output',
          input: { handle_id: '12345' },
        },
        {
          type: 'tool_call_finish',
          id: 'call-bg-out',
          name: 'process_output',
          input: { handle_id: capturedHandleId, tail_lines: 20 },
        },
        { type: 'message_stop', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'text_delta', text: 'background process inspected' },
        { type: 'message_stop', finishReason: 'stop' },
      ],
    ]);

    const session = new AgentSession({
      workspaceRoot: root,
      toolResultsDirectory: resultsRoot,
      defaultProfile: testProfile,
      defaultProvider: provider,
      mode: 'FullAccess',
    });
    session.tools.register(createRunCommandTool(shellEnv));
    session.tools.register(processOutputTool);
    session.tools.register(processKillTool);

    let badPidErrored = false;
    let outputResult = '';
    for await (const event of session.run('start bg server')) {
      if (event.type === 'tool_finish' && event.id === 'call-bg-start') {
        expect(event.isError).toBe(false);
        const parsed = JSON.parse(event.result) as { handleId: string; status: string };
        expect(parsed.handleId).toMatch(BACKGROUND_PROCESS_HANDLE_PATTERN);
        expect(parsed.status).toBe('running');
        capturedHandleId = parsed.handleId;
      }
      if (event.type === 'tool_finish' && event.id === 'call-bg-bad-pid') {
        badPidErrored = event.isError;
      }
      if (event.type === 'tool_finish' && event.id === 'call-bg-out') {
        outputResult = event.result;
      }
    }

    expect(badPidErrored).toBe(true);
    expect(outputResult).toContain(capturedHandleId);
    expect(session.processRegistry.get(capturedHandleId)?.status).toBe('running');

    // session.destroy() MUST terminate all surviving background process trees
    await session.destroy();
    expect(session.processRegistry.get(capturedHandleId)?.status).toBe('killed');
  });

  it('I6: AgentSession.destroy() still terminates background processes even when a plugin teardown throws', async () => {
    const root = makeTempDir('kpbl-session-bg-teardown-');
    const resultsRoot = makeTempDir('kpbl-results-bg-teardown-');
    const session = new AgentSession({
      workspaceRoot: root,
      toolResultsDirectory: resultsRoot,
      defaultProfile: testProfile,
      defaultProvider: makeScriptedProvider([]),
      mode: 'FullAccess',
    });

    await session.use({
      name: 'failing-teardown-plugin',
      setup() {},
      async teardown() {
        throw new Error('simulated plugin teardown failure');
      },
    });

    const handle = session.processRegistry.spawn({
      command: 'node sleeper',
      cwd: root,
      executable: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 30000)'],
      env: { PATH: process.env.PATH },
    });
    expect(session.processRegistry.get(handle.handleId)?.status).toBe('running');

    try {
      await expect(session.destroy()).rejects.toBeInstanceOf(AggregateError);
      expect(session.processRegistry.get(handle.handleId)?.status).toBe('killed');
    } finally {
      await session.processRegistry.destroyAll();
    }
  });

  it('LOW: redacts ghp_, github_pat_, and AKIA secret tokens from background process output', async () => {
    const logDir = makeTempDir('kpbl-proc-secrets-');
    const registry = new ChildProcessRegistry({ logDir, sessionId: 'sess-redact' });
    const fakeGhp = ['ghp', 'a1b2c3d4e5f6g7h8i9j0'].join('_');
    const fakePat = ['github', 'pat', '11ABCDEF0123456789_xyz'].join('_');
    const fakeAws = ['AKIA', '0123456789ABCDEF'].join('');

    try {
      const handle = registry.spawn({
        command: 'node print-tokens',
        cwd: logDir,
        executable: process.execPath,
        args: ['-e', `console.log("${fakeGhp} ${fakePat} ${fakeAws}");`],
        env: { PATH: process.env.PATH },
      });
      await new Promise<void>((resolve) => {
        registry.onExit(handle.handleId, () => resolve());
      });

      const out = registry.readOutput(handle.handleId);
      expect(out.output).not.toContain(fakeGhp);
      expect(out.output).not.toContain(fakePat);
      expect(out.output).not.toContain(fakeAws);
      expect(out.output).toContain('[REDACTED]');
    } finally {
      await registry.destroyAll();
    }
  });
});
