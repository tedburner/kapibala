import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentSession,
  type LogEvent,
  type ModelEvent,
  type ModelProfile,
  type ModelProvider,
  StructuredLogger,
  builtinTools,
  detectShell,
} from '@kiturone/kapibala';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HooksConfigService,
  attachHooksToSession,
  executeHookCommand,
} from '../src/host/hooks/index.js';

const testProfile: ModelProfile = {
  id: 'mock-host-hooks',
  name: 'Mock Host Hooks',
  provider: 'openai-compatible',
  modelName: 'mock-host-hooks',
  contextWindow: 32_000,
  maxOutputTokens: 1_024,
  baseURL: 'http://localhost',
  apiKeyEnv: 'MOCK_KEY',
  apiKey: 'test-key',
};

function makeScriptedProvider(turns: Array<() => ModelEvent[]>): ModelProvider {
  let index = 0;
  return {
    name: 'mock-host-hooks',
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

function writeHookScript(dir: string, name: string, code: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, code, 'utf8');
  return `node "${file.replaceAll('\\', '/')}"`;
}

describe('Host M6.1 HooksConfigService & runner', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it('enforces project trust + SHA-256 digest gate (untrusted / unapproved / modified = zero execution)', async () => {
    const homeDir = makeTempDir('kpbl-hooks-home-');
    const projectRoot = makeTempDir('kpbl-hooks-proj-');
    const markerFile = path.join(projectRoot, 'hook-ran.txt');
    const markerEsc = markerFile.replaceAll('\\', '/');

    fs.mkdirSync(path.join(projectRoot, '.kapibala'), { recursive: true });
    const hooksFile = path.join(projectRoot, '.kapibala', 'hooks.json');
    const scriptsDir = makeTempDir('kpbl-hooks-scripts-');
    const markerCmd = writeHookScript(
      scriptsDir,
      'marker.cjs',
      `require('fs').writeFileSync(${JSON.stringify(markerEsc)}, process.env.KPBL_HOOK_EVENT || 'missing');`,
    );
    const tamperedCmd = writeHookScript(
      scriptsDir,
      'tampered.cjs',
      `require('fs').writeFileSync(${JSON.stringify(markerEsc)}, 'tampered');`,
    );
    fs.writeFileSync(
      hooksFile,
      JSON.stringify(
        {
          version: 1,
          hooks: {
            UserPromptSubmit: [
              {
                id: 'proj-marker',
                command: markerCmd,
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const auditEvents: LogEvent[] = [];
    const opEvents: LogEvent[] = [];
    const logger = new StructuredLogger({
      operationSink: {
        async write(ev) {
          opEvents.push(ev);
        },
      },
      auditSink: {
        async write(ev) {
          auditEvents.push(ev);
        },
      },
    });

    // 1. Untrusted project -> zero execution, approveProject rejected
    let trusted = false;
    const service = new HooksConfigService({
      homeDir,
      projectRoot,
      isProjectTrusted: () => trusted,
      eventLogger: logger,
      sessionId: 'sess-hooks-gate',
    });

    expect(service.getEffectiveHooks('UserPromptSubmit')).toHaveLength(0);
    expect(service.getSnapshot().projectStatus.pendingApproval).toBe(true);
    await expect(service.approveProject()).rejects.toThrow(/PROJECT_UNTRUSTED/);

    // 2. Trusted but unapproved SHA-256 -> still zero execution
    trusted = true;
    expect(service.getEffectiveHooks('UserPromptSubmit')).toHaveLength(0);
    expect(service.getSnapshot().projectStatus.approved).toBe(false);
    expect(service.getSnapshot().projectStatus.pendingApproval).toBe(true);

    const session1 = new AgentSession({
      workspaceRoot: projectRoot,
      defaultProfile: testProfile,
      defaultProvider: makeScriptedProvider([
        () => [
          { type: 'text_delta', text: 'ok' },
          { type: 'message_stop', finishReason: 'stop' },
        ],
      ]),
      mode: 'FullAccess',
    });
    attachHooksToSession(session1, service, {
      projectRoot,
      executionRoot: projectRoot,
      eventLogger: logger,
    });
    for await (const _ev of session1.run('hello')) {
      // drain
    }
    expect(fs.existsSync(markerFile)).toBe(false);

    // 3. Approve SHA-256 -> writes audit log, hook executes!
    const snap = await service.approveProject(service.getSnapshot().projectStatus.currentSha256);
    expect(snap.projectStatus.approved).toBe(true);
    expect(snap.projectStatus.pendingApproval).toBe(false);
    expect(
      auditEvents.some(
        (ev) => ev.domain === 'host.hook' && ev.event === 'hook.project_digest_approved',
      ),
    ).toBe(true);
    // Digest MUST be stored in homeDir/.kapibala/trust-digests.json, NEVER inside projectRoot/.kapibala/
    expect(fs.existsSync(path.join(homeDir, '.kapibala', 'trust-digests.json'))).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, '.kapibala', 'trust-digests.json'))).toBe(false);

    for await (const _ev of session1.run('hello approved')) {
      // drain
    }
    expect(fs.existsSync(markerFile)).toBe(true);
    expect(fs.readFileSync(markerFile, 'utf8')).toBe('UserPromptSubmit');

    // 4. Modify .kapibala/hooks.json after approval -> immediately invalidated -> zero execution!
    fs.unlinkSync(markerFile);
    fs.writeFileSync(
      hooksFile,
      JSON.stringify(
        {
          version: 1,
          hooks: {
            UserPromptSubmit: [
              {
                id: 'proj-marker',
                command: tamperedCmd,
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    expect(service.getEffectiveHooks('UserPromptSubmit')).toHaveLength(0);
    for await (const _ev of session1.run('hello tampered')) {
      // drain
    }
    expect(fs.existsSync(markerFile)).toBe(false);
    expect(opEvents.some((e) => e.domain === 'host.hook' && e.event === 'hook.executed')).toBe(
      true,
    );
  });

  it('pwsh 下原生命令退出码 2 仍阻断工具，不能降级为普通失败', async (ctx) => {
    const root = makeTempDir('kpbl-hook-pwsh-');
    // 显式选择 pwsh，否则装有 Git Bash 的 Windows 机器会绕过这条分支。
    let shell: ReturnType<typeof detectShell>;
    try {
      shell = detectShell({ preference: 'pwsh', cwd: root });
    } catch {
      return ctx.skip('未安装可用的 pwsh');
    }
    const command = writeHookScript(root, 'deny.cjs', 'process.exit(2);');
    const result = await executeHookCommand(
      {
        id: 'deny',
        scope: 'global',
        event: 'PreToolUse',
        command,
        timeoutMs: 10_000,
        enabled: true,
      },
      { event: 'PreToolUse', sessionId: 'pwsh', projectRoot: root, executionRoot: root },
      { shell },
    );
    expect(result.outcome).toBe('block');
  });

  it('executes stdin JSON + KPBL_* env, handles exit 0 / 2 (audit) / non-zero, timeout kill, and toggle', async () => {
    const homeDir = makeTempDir('kpbl-hooks-run-home-');
    const projectRoot = makeTempDir('kpbl-hooks-run-proj-');
    const probeFile = path.join(projectRoot, 'stdin-probe.json');
    const probeEsc = probeFile.replaceAll('\\', '/');

    const scriptsDir = makeTempDir('kpbl-hooks-run-scripts-');
    const ctxCmd = writeHookScript(
      scriptsDir,
      'ctx.cjs',
      `const fs = require('fs');
const d = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(probeEsc)}, JSON.stringify({
  stdin: JSON.parse(d),
  env: {
    proj: process.env.KPBL_PROJECT_ROOT,
    exec: process.env.KPBL_EXECUTION_ROOT,
    sess: process.env.KPBL_SESSION_ID,
    ev: process.env.KPBL_HOOK_EVENT,
    nodeOpts: process.env.NODE_OPTIONS || null,
  },
}));
console.log(JSON.stringify({ additionalContext: 'injected-from-hook' }));`,
    );
    const warnCmd = writeHookScript(scriptsDir, 'warn.cjs', 'process.exit(1);');
    const timeoutCmd = writeHookScript(scriptsDir, 'timeout.cjs', 'setTimeout(() => {}, 10000);');
    const blockCmd = writeHookScript(
      scriptsDir,
      'block.cjs',
      "process.stderr.write('denied by PreToolUse exit-2'); process.exit(2);",
    );

    fs.mkdirSync(path.join(homeDir, '.kapibala'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.kapibala', 'hooks.json'),
      JSON.stringify(
        {
          version: 1,
          hooks: {
            UserPromptSubmit: [
              {
                id: 'global-ctx',
                command: ctxCmd,
              },
              {
                id: 'global-warn-nonzero',
                command: warnCmd,
              },
              {
                id: 'global-timeout',
                // Windows 上 PowerShell 拉起 node 子进程常需 1.5s 以上，早于子进程就绪就开始强杀
                // 会残留孤儿进程占住项目目录导致清理 EPERM；给足启动窗口再验超时终止。
                timeoutMs: process.platform === 'win32' ? 3_000 : 1_500,
                command: timeoutCmd,
              },
            ],
            PreToolUse: [
              {
                id: 'block-write',
                matcher: 'write_file|edit_file',
                command: blockCmd,
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const auditEvents: LogEvent[] = [];
    const opEvents: LogEvent[] = [];
    const logger = new StructuredLogger({
      operationSink: {
        async write(ev) {
          opEvents.push(ev);
        },
      },
      auditSink: {
        async write(ev) {
          auditEvents.push(ev);
        },
      },
    });

    const service = new HooksConfigService({
      homeDir,
      projectRoot,
      isProjectTrusted: () => true,
      eventLogger: logger,
      sessionId: 'sess-hooks-exec',
    });

    const session = new AgentSession({
      workspaceRoot: projectRoot,
      defaultProfile: testProfile,
      defaultProvider: makeScriptedProvider([
        () => [
          {
            type: 'tool_call_finish',
            id: 'call-w1',
            name: 'write_file',
            input: { path: 'demo.txt', content: 'abc' },
          },
          { type: 'message_stop', finishReason: 'tool_calls' },
        ],
        () => [
          { type: 'text_delta', text: 'handled block' },
          { type: 'message_stop', finishReason: 'stop' },
        ],
      ]),
      mode: 'FullAccess',
    });
    for (const tool of builtinTools) session.tools.register(tool);

    attachHooksToSession(session, service, {
      projectRoot,
      executionRoot: projectRoot,
      eventLogger: logger,
    });

    let blockedToolResult = '';
    for await (const ev of session.run('try write')) {
      if (ev.type === 'tool_finish' && ev.id === 'call-w1') {
        expect(ev.isError).toBe(true);
        blockedToolResult = ev.result;
      }
    }

    // 1. Verify stdin JSON & sanitized KPBL_* env
    const probe = JSON.parse(fs.readFileSync(probeFile, 'utf8')) as {
      stdin: { event: string; prompt?: string };
      env: { proj: string; exec: string; sess: string; ev: string; nodeOpts: string | null };
    };
    expect(probe.stdin.event).toBe('UserPromptSubmit');
    expect(probe.stdin.prompt).toBe('try write');
    expect(probe.env.ev).toBe('UserPromptSubmit');
    expect(probe.env.proj).toBeTruthy();
    expect(probe.env.nodeOpts).toBeNull();

    // 2. Verify non-zero exit (1) and timeout logged as warnings and did NOT crash the turn
    expect(opEvents.some((e) => e.domain === 'host.hook' && e.event === 'hook.failed')).toBe(true);
    expect(opEvents.some((e) => e.domain === 'host.hook' && e.event === 'hook.timeout')).toBe(true);

    // 3. Verify exit-2 hard block rejected write_file AND wrote audit log
    expect(blockedToolResult).toContain('denied by PreToolUse exit-2');
    expect(fs.existsSync(path.join(projectRoot, 'demo.txt'))).toBe(false);
    expect(
      auditEvents.some(
        (e) =>
          e.domain === 'host.hook' &&
          e.event === 'hook.blocked' &&
          e.fields.hookEvent === 'PreToolUse' &&
          e.fields.exitCode === 2,
      ),
    ).toBe(true);

    // 4. Verify per-hook toggle disables the hook & emits audit event
    await service.setHookEnabled('block-write', false);
    expect(service.getEffectiveHooks('PreToolUse')).toHaveLength(0);
    expect(auditEvents.some((e) => e.domain === 'host.hook' && e.event === 'hook.toggled')).toBe(
      true,
    );
  });
});
