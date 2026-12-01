import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { AgentSession, type ModelProfile, type ModelProvider } from '@kiturone/kapibala';
import { LocalClient } from '@kiturone/kapibala-host/client';
import { loadSettings, trustProject } from '@kiturone/kapibala-host/internal';
import { PROTOCOL_VERSION, SERVER_CAPABILITIES } from '@kiturone/kapibala-host/protocol';
import { createStdioTransport } from '@kiturone/kapibala-host/transport';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultCommandDispatcher } from '../src/commands/assemble.js';
import type { CommandContext } from '../src/commands/dispatcher.js';
import { LocalHostServer } from '../src/local-host/server.js';

const mockProfile: ModelProfile = {
  id: 'mock-cli-hooks',
  name: 'Mock CLI Hooks',
  provider: 'openai-compatible',
  modelName: 'mock-cli-hooks',
  contextWindow: 32_000,
  maxOutputTokens: 1_024,
  baseURL: 'http://localhost',
  apiKeyEnv: 'MOCK_KEY',
  apiKey: 'test-key',
};

const mockProvider: ModelProvider = {
  name: 'mock-cli-hooks',
  assembleToolResults(results) {
    return [{ role: 'tool', content: results }];
  },
  async *create() {
    yield { type: 'text_delta', text: 'ok' };
    yield { type: 'message_stop', finishReason: 'stop' };
  },
};

describe('CLI M6.1 /hooks command & Wire v2 hooks RPCs', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports /hooks list, /hooks approve-project, /hooks disable <id>, and /hooks enable <id>', async () => {
    const homeDir = makeTempDir('kpbl-cli-hooks-home-');
    const projectRoot = makeTempDir('kpbl-cli-hooks-proj-');

    trustProject(loadSettings({ homeDir }).settings, projectRoot, { homeDir });
    fs.mkdirSync(path.join(homeDir, '.kapibala'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.kapibala', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          PreToolUse: [
            {
              id: 'global-guard',
              matcher: 'run_command',
              command: 'echo guard',
            },
          ],
        },
      }),
      'utf8',
    );
    fs.mkdirSync(path.join(projectRoot, '.kapibala'), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, '.kapibala', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          Stop: [
            {
              id: 'proj-typecheck',
              command: 'pnpm typecheck',
            },
          ],
        },
      }),
      'utf8',
    );

    const session = new AgentSession({
      workspaceRoot: projectRoot,
      defaultProfile: mockProfile,
      defaultProvider: mockProvider,
    });
    const dispatcher = createDefaultCommandDispatcher();
    const logs: string[] = [];
    const ctx: CommandContext = {
      session,
      settings: loadSettings({ homeDir }).settings,
      onModelSwitched: () => {},
      homeDir,
      projectRoot,
      confirm: async () => true,
      onExit: () => {},
      output: {
        write: (chunk) => {
          logs.push(chunk);
        },
        log: (line) => {
          logs.push(line);
        },
        error: (line) => {
          logs.push(`ERR:${line}`);
        },
      },
    };

    // 1. /hooks list shows pending approval
    await dispatcher.dispatch('/hooks list', ctx);
    expect(logs.join('\n')).toContain('global-guard');
    expect(logs.join('\n')).toContain('proj-typecheck');
    expect(logs.join('\n')).toContain('待确认摘要');

    // 2. /hooks approve-project approves digest
    logs.length = 0;
    await dispatcher.dispatch('/hooks approve-project', ctx);
    expect(logs.join('\n')).toContain('已批准当前项目生命周期钩子摘要');

    logs.length = 0;
    await dispatcher.dispatch('/hooks', ctx);
    expect(logs.join('\n')).toContain('已信任且已批准');
    expect(logs.join('\n')).toContain('生效中');

    // 3. /hooks disable & /hooks enable
    logs.length = 0;
    await dispatcher.dispatch('/hooks disable proj-typecheck', ctx);
    expect(logs.join('\n')).toContain('已停用生命周期钩子 [proj-typecheck]');

    logs.length = 0;
    await dispatcher.dispatch('/hooks list', ctx);
    expect(logs.join('\n')).toContain('已停用');

    logs.length = 0;
    await dispatcher.dispatch('/hooks enable proj-typecheck', ctx);
    expect(logs.join('\n')).toContain('已启用生命周期钩子 [proj-typecheck]');

    // Audit records written to isolated homeDir
    const auditDir = path.join(homeDir, '.kapibala', 'audit');
    expect(fs.existsSync(auditDir)).toBe(true);
    expect(fs.readdirSync(auditDir).length).toBeGreaterThan(0);
  });

  it('requires confirm or matching sha256 prefix for /hooks approve-project', async () => {
    const homeDir = makeTempDir('kpbl-cli-hooks-confirm-home-');
    const projectRoot = makeTempDir('kpbl-cli-hooks-confirm-proj-');
    trustProject(loadSettings({ homeDir }).settings, projectRoot, { homeDir });
    fs.mkdirSync(path.join(projectRoot, '.kapibala'), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, '.kapibala', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: { Stop: [{ id: 'stop-1', command: 'echo ok' }] },
      }),
      'utf8',
    );
    const session = new AgentSession({
      workspaceRoot: projectRoot,
      defaultProfile: mockProfile,
      defaultProvider: mockProvider,
    });
    const dispatcher = createDefaultCommandDispatcher();
    const logs: string[] = [];
    const ctx: CommandContext = {
      session,
      settings: loadSettings({ homeDir }).settings,
      onModelSwitched: () => {},
      homeDir,
      projectRoot,
      onExit: () => {},
      output: {
        write: (c) => logs.push(c),
        log: (l) => logs.push(l),
        error: (l) => logs.push(`ERR:${l}`),
      },
    };

    // Interactive decline
    ctx.confirm = async () => false;
    await dispatcher.dispatch('/hooks approve-project', ctx);
    expect(logs.join('\n')).toContain('已取消批准');

    // Non-interactive without prefix fails
    ctx.confirm = undefined;
    logs.length = 0;
    await dispatcher.dispatch('/hooks approve-project', ctx);
    expect(logs.join('\n')).toContain('必须显式传入摘要前缀');

    // Non-interactive with matching prefix succeeds
    const shaMatch = logs.join('\n').match(/SHA-256:\s*([a-f0-9]{64})/i);
    expect(shaMatch?.[1]).toBeTruthy();
    logs.length = 0;
    await dispatcher.dispatch(`/hooks approve-project ${shaMatch![1]!.slice(0, 12)}`, ctx);
    expect(logs.join('\n')).toContain('已批准当前项目生命周期钩子摘要');
  });

  it('serves hooks/list, hooks/approveProject, and hooks/toggle over Wire v2 hooks capability', async () => {
    const homeDir = makeTempDir('kpbl-wire-hooks-home-');
    const projectRoot = makeTempDir('kpbl-wire-hooks-proj-');
    trustProject(loadSettings({ homeDir }).settings, projectRoot, { homeDir });
    fs.mkdirSync(path.join(projectRoot, '.kapibala'), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, '.kapibala', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          PostToolUse: [
            {
              id: 'proj-lint',
              matcher: 'write_file|edit_file',
              command: 'pnpm lint',
            },
          ],
        },
      }),
      'utf8',
    );

    const c2s = new PassThrough();
    const s2c = new PassThrough();
    const clientTransport = createStdioTransport(s2c, c2s);
    const serverTransport = createStdioTransport(c2s, s2c);
    const server = new LocalHostServer({
      homeDir,
      create: async () => {
        throw new Error('not used');
      },
    });
    const serverAccept = server.accept(serverTransport);
    const client = await LocalClient.connect(clientTransport, {
      protocolVersion: PROTOCOL_VERSION,
      clientName: 'hooks-wire-test',
      capabilities: [...SERVER_CAPABILITIES],
    });
    try {
      expect(PROTOCOL_VERSION).toBe(2);
      expect(SERVER_CAPABILITIES).toContain('hooks');

      const snap1 = await client.call('hooks/list', { workspaceRoot: projectRoot });
      expect(snap1.projectStatus.exists).toBe(true);
      expect(snap1.projectStatus.pendingApproval).toBe(true);
      expect(snap1.projectHooks).toHaveLength(1);
      expect(snap1.projectHooks[0]!.active).toBe(false);

      const snap2 = await client.call('hooks/approveProject', {
        workspaceRoot: projectRoot,
        sha256: snap1.projectStatus.currentSha256!,
      });
      expect(snap2.projectStatus.approved).toBe(true);
      expect(snap2.projectHooks[0]!.active).toBe(true);

      const snap3 = await client.call('hooks/toggle', {
        workspaceRoot: projectRoot,
        hookId: 'proj-lint',
        enabled: false,
        scope: 'project',
      });
      expect(snap3.projectHooks[0]!.enabled).toBe(false);
      expect(snap3.projectHooks[0]!.active).toBe(false);
    } finally {
      await client.close();
      await server.shutdown();
      await serverAccept.catch(() => {});
    }
  });
});
