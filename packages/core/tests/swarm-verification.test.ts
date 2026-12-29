import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { AgentSession, createRunCommandTool, detectShell } from '../src/index.js';
import { ScriptedProvider } from './helpers/mock.js';

it('验证命令经过真实审批，在组合副本内运行节点测试，拒绝任意命令拼接', async () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-check-')));
  const root = path.join(home, 'tree');
  fs.mkdirSync(root);
  fs.writeFileSync(
    path.join(root, 'test.mjs'),
    "import test from 'node:test';import fs from 'node:fs';test('sample',()=>fs.writeFileSync('ran','ok'));",
  );
  const approval = vi.fn(async () => 'allow_once' as const);
  const session = new AgentSession({
    defaultProfile: {
      id: 'local',
      name: 'local',
      modelName: 'test',
      provider: 'openai-compatible',
      baseURL: 'http://127.0.0.1:9',
      apiKeyEnv: 'NONE',
      contextWindow: '32K',
    },
    defaultProvider: new ScriptedProvider([]),
    rootDir: home,
    mode: 'Approval',
    loggingDirectory: path.join(home, 'logs'),
    approvalChannel: { requestApproval: approval },
  });
  try {
    session.tools.register(
      createRunCommandTool(
        detectShell({
          cwd: home,
          preference: process.platform === 'win32' ? 'powershell' : 'bash',
        }),
      ),
    );
    const before = vi.fn(async () => {});
    const run = (command: string) =>
      session.runVerification(root, command, new AbortController().signal, before);
    const cmd = 'node --test --test-reporter=tap ./test.mjs';
    await expect(run(`${cmd};echo unsafe`)).rejects.toThrow();
    const result = await run(cmd);
    expect(approval).toHaveBeenCalled();
    expect(before).toHaveBeenCalledOnce();
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain('# pass 1');
    expect(fs.existsSync(path.join(home, 'ran'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'ran'), 'utf8')).toBe('ok');
    // 审批等待期间切入 Plan Mode 时，必须拦截执行且不得运行命令
    fs.rmSync(path.join(root, 'ran'));
    approval.mockImplementationOnce(async () => {
      session.setPermissionMode('plan');
      return 'allow_once';
    });
    await expect(run(cmd)).rejects.toThrow('SWARM_SHELL_DENIED');
    expect(fs.existsSync(path.join(root, 'ran'))).toBe(false);
  } finally {
    await session.destroy();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}, 25000);
