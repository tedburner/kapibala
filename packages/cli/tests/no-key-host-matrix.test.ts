import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { AgentSession, SessionManager } from '@kiturone/kapibala';
import { LocalClient } from '@kiturone/kapibala-host/client';
import { loadBuiltinSqlite } from '@kiturone/kapibala-host/host';
import { CliModelBindings } from '@kiturone/kapibala-host/internal';
import {
  ProjectMemoryStore,
  type UserSettings,
  createUserSettingsSkeleton,
  loadSettings,
  saveGlobalSettings,
  trustProject,
} from '@kiturone/kapibala-host/internal';
import { registerBuiltinTools } from '@kiturone/kapibala-host/internal';
import type { WireEvent } from '@kiturone/kapibala-host/protocol';
import { createStdioTransport } from '@kiturone/kapibala-host/transport';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type LocalModelServer,
  type LocalProtocol,
  startLocalModelServer,
} from '../../core/tests/helpers/local-model-server.js';
import { createResourceFactory } from '../src/local-host/resources.js';
import { LocalHostServer } from '../src/local-host/server.js';
import { runOneShot } from '../src/oneshot.js';

const FIXTURE_KEY = 'fixture-model-key-0001';
const ENV_SENTINEL = 'env-credential-must-not-be-used';
const offer = { protocolVersion: 2, clientName: 'no-key', capabilities: [] };
const bases: string[] = [];
const servers: LocalModelServer[] = [];

beforeEach(() => {
  vi.stubEnv('OPENAI_API_KEY', ENV_SENTINEL);
  vi.stubEnv('ANTHROPIC_API_KEY', ENV_SENTINEL);
  vi.stubEnv('DEEPSEEK_API_KEY', ENV_SENTINEL);
});

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const base of bases.splice(0)) fs.rmSync(base, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function workspace(): { base: string; root: string; homeDir: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-no-key-host-'));
  bases.push(base);
  const root = path.join(base, 'workspace');
  const homeDir = path.join(base, 'home');
  fs.mkdirSync(root);
  fs.mkdirSync(homeDir);
  return { base, root, homeDir };
}

async function localServer(): Promise<LocalModelServer> {
  const server = await startLocalModelServer();
  servers.push(server);
  return server;
}

function configure(
  homeDir: string,
  server: LocalModelServer,
  protocol: LocalProtocol,
  modelName: string,
): UserSettings {
  const settings = createUserSettingsSkeleton();
  settings.defaultModel = 'local-fixture';
  settings.profiles = [
    {
      id: 'local-fixture',
      name: 'Local Fixture',
      provider:
        protocol === 'chat'
          ? 'openai-compatible'
          : protocol === 'anthropic'
            ? 'anthropic'
            : 'openai-responses',
      baseURL: server.baseURL,
      modelName,
      apiKey: FIXTURE_KEY,
      apiKeyEnv: 'FIXTURE_MODEL_KEY_UNUSED',
      contextWindow: 128_000,
    },
  ];
  saveGlobalSettings(settings, { homeDir });
  return settings;
}

function pair() {
  const a = new PassThrough();
  const b = new PassThrough();
  return [createStdioTransport(a, b), createStdioTransport(b, a)] as const;
}

function textOf(events: WireEvent[]): string {
  return events
    .filter(
      (event): event is Extract<WireEvent, { type: 'text_delta' }> => event.type === 'text_delta',
    )
    .map((event) => event.payload.text)
    .join('');
}

function assertNoEnvironmentCredential(server: LocalModelServer): void {
  for (const request of server.requests) {
    expect(JSON.stringify(request.headers)).not.toContain(ENV_SENTINEL);
    expect(JSON.stringify(request.body)).not.toContain(ENV_SENTINEL);
    if (request.protocol === 'anthropic') {
      expect(request.headers['x-api-key']).toBe(FIXTURE_KEY);
    }
    expect(request.headers.authorization).toContain(FIXTURE_KEY);
  }
}

describe('no-key CLI and local-host matrix', () => {
  it('injects project memory and reads topic notes in the CLI root session', async () => {
    const { root, homeDir } = workspace();
    const server = await localServer();
    const settings = configure(homeDir, server, 'chat', 'fixture-chat');
    trustProject(settings, root, { homeDir });
    const memory = new ProjectMemoryStore({ homeDirectory: homeDir, workspaceRoot: root });
    await memory.write('MEMORY.md', 'Deployment notes live in deploy.md.');
    await memory.write('deploy.md', 'Use the staging environment for smoke tests.');
    server.script(
      'chat',
      {
        kind: 'tools',
        calls: [{ id: 'memory-call', name: 'memory_read', input: { path: 'deploy.md' } }],
      },
      { kind: 'text', text: 'memory read complete' },
    );

    const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [bin, '--disable-shell', '--no-mcp', '--prompt', 'Read the deployment notes'],
      {
        cwd: root,
        timeout: 15_000,
        env: {
          HOME: homeDir,
          USERPROFILE: homeDir,
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
        },
      },
    );

    expect(stdout).toContain('memory read complete');
    const names = (server.requests[0]!.body.tools as { function: { name: string } }[]).map(
      (tool) => tool.function.name,
    );
    expect(names).toEqual(
      expect.arrayContaining([
        'history_search',
        'history_read',
        'history_list',
        'board_list',
        'board_claim',
        'board_add',
        'board_submit',
        'lsp_query',
      ]),
    );
    expect(names).not.toContain('exit_plan_mode');
    expect(server.requests[0]?.body.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'system',
          content: expect.stringContaining('Deployment notes live in deploy.md.'),
        }),
      ]),
    );
    expect(server.requests[1]?.body.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'tool',
          tool_call_id: 'memory-call',
          content: expect.stringContaining('Use the staging environment for smoke tests.'),
        }),
      ]),
    );
    server.assertConsumed();
  });

  it('无 SQLite 进程使用文本检索，显式非交互 Plan 在发出请求前拒绝', async () => {
    const { root, homeDir } = workspace();
    const server = await localServer();
    const settings = configure(homeDir, server, 'chat', 'fixture-chat');
    trustProject(settings, root, { homeDir });
    const memory = new ProjectMemoryStore({ homeDirectory: homeDir, workspaceRoot: root });
    await memory.write('MEMORY.md', '用户喜欢蓝瓶咖啡');
    const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
    const invoke = (...args: string[]) =>
      promisify(execFile)(
        process.execPath,
        [
          ...(process.allowedNodeEnvironmentFlags.has('--no-experimental-sqlite')
            ? ['--no-experimental-sqlite']
            : []),
          bin,
          '--disable-shell',
          '--no-mcp',
          '--prompt',
          'search notes',
          ...args,
        ],
        {
          cwd: root,
          timeout: 15000,
          env: {
            HOME: homeDir,
            USERPROFILE: homeDir,
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
          },
        },
      );
    await expect(invoke('--permission', 'plan')).rejects.toMatchObject({
      stderr: expect.stringContaining('INTERACTIVE_PLAN_REQUIRED'),
    });
    expect(server.requests).toHaveLength(0);
    server.script(
      'chat',
      {
        kind: 'tools',
        calls: [{ id: 'text-search', name: 'history_search', input: { query: '咖啡' } }],
      },
      { kind: 'text', text: 'done' },
    );
    await invoke();
    const tools = server.requests[0]!.body.tools as { function: { name: string } }[];
    expect(tools.map((t) => t.function.name)).not.toContain('history_query');
    expect(server.requests[1]!.body.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'tool',
          tool_call_id: 'text-search',
          content: expect.stringContaining('蓝瓶咖啡'),
        }),
      ]),
    );
    server.assertConsumed();
  });

  it('runs a real one-shot tool transaction through CliModelBindings without environment keys', async () => {
    const { root, homeDir } = workspace();
    const server = await localServer();
    server.script(
      'chat',
      {
        kind: 'tools',
        calls: [
          {
            id: 'cli-call',
            name: 'write_file',
            input: { path: 'cli-proof.txt', content: 'cli proof' },
          },
        ],
      },
      { kind: 'text', text: 'cli finished' },
    );
    configure(homeDir, server, 'chat', 'fixture-chat');
    const loaded = loadSettings({ cwd: root, homeDir });
    const profile = loaded.settings.profiles.find(
      (candidate) => candidate.id === loaded.settings.defaultModel,
    )!;
    const models = new CliModelBindings(loaded.settings, profile);
    const manager = new SessionManager({ workspaceRoot: root, homeDirectory: homeDir });
    const handle = await manager.create();
    const session = new AgentSession({
      workspaceRoot: root,
      executionCwd: root,
      projectRoot: root,
      store: handle.store,
      conversationId: handle.conversationId,
      defaultProfile: models.defaultBinding.profile,
      defaultProvider: models.defaultBinding.provider,
      loggingDirectory: path.join(root, 'logs'),
      mode: 'FullAccess',
    });
    registerBuiltinTools(session.tools, { cwd: root, disableShell: true });
    models.attach(session);
    const output: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      output.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    let status = -1;
    let persisted: Awaited<ReturnType<typeof handle.store.load>> = [];
    try {
      status = await runOneShot({ session, prompt: 'write through one shot' });
      persisted = await handle.store.load();
    } finally {
      write.mockRestore();
      await handle.release();
    }

    expect(status).toBe(0);
    expect(fs.readFileSync(path.join(root, 'cli-proof.txt'), 'utf8')).toBe('cli proof');
    expect(output.join('')).toContain('cli finished');
    expect(persisted.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ]);
    expect(
      persisted
        .flatMap((message) => message.content)
        .filter((block) => block.type === 'tool_result'),
    ).toEqual([expect.objectContaining({ toolUseId: 'cli-call', isError: false })]);
    expect(server.requests).toHaveLength(2);
    expect(server.pending()).toBe(0);
    assertNoEnvironmentCredential(server);
    server.assertConsumed();
  }, 20_000);

  it('serves a redacted snapshot, deduplicates operation IDs, and consumes every scripted turn', async () => {
    const { root, homeDir } = workspace();
    const server = await localServer();
    server.script(
      'responses',
      {
        kind: 'tools',
        calls: [
          {
            id: 'host-call',
            name: 'write_file',
            input: { path: 'host-proof.txt', content: 'host proof' },
          },
        ],
      },
      {
        kind: 'text',
        text: 'before fixture-model-key-0001 after',
        chunks: ['before ', 'fixture-model-', 'key-0001', ' after'],
      },
    );
    const settings = configure(homeDir, server, 'responses', 'fixture-responses');
    trustProject(settings, root, { homeDir });
    const factory = createResourceFactory({ homeDir });
    const host = new LocalHostServer({ homeDir, create: factory.create });
    const [wire, peer] = pair();
    const serving = host.accept(peer);
    const approvals: string[] = [];
    const client = await LocalClient.connect(
      wire,
      {
        ...offer,
        capabilities: [
          'sessions',
          'approval',
          'question',
          'plan_mode',
          'lsp_query',
          'boards',
          'swarm',
          ...(loadBuiltinSqlite() ? ['sqlite_memory_index'] : []),
        ],
      },
      {
        approval: async (request) => {
          approvals.push(request.target);
          return 'allow_once';
        },
      },
    );
    const events: WireEvent[] = [];
    client.subscribe((event) => events.push(event));
    try {
      const created = (await client.call('session/create', { workspaceRoot: root })) as {
        sessionId: string;
      };
      const control = (await client.call('session/attach', {
        sessionId: created.sessionId,
        mode: 'control',
      })) as { sessionId: string; streamEpoch: string; controlEpoch: string };
      const scope = {
        sessionId: control.sessionId,
        streamEpoch: control.streamEpoch,
        controlEpoch: control.controlEpoch,
      };
      expect(await client.call('boards/list', scope)).toEqual({ items: [] });
      const empty = await client.call('swarm/get', scope);
      expect(empty).toMatchObject({ revision: 0, runId: '', tasks: [] });
      const watching = client.call('swarm/watch', { ...scope, revision: 0 });
      const command = {
        ...scope,
        operationId: 'create-work',
        revision: 0,
        template: 'research' as const,
        goal: '核查入口',
      };
      const draft = (await client.call('swarm/plan', command)) as {
        runId: string;
        revision: number;
      };
      expect(draft).toMatchObject({ revision: 1, status: 'preview' });
      expect(await watching).toEqual(draft);
      expect(await client.call('swarm/plan', command)).toEqual(draft);
      const page = await client.call('swarm/posts', {
        ...scope,
        runId: draft.runId,
        after: 1,
        limit: 1,
      });
      expect(page).toMatchObject({ items: [{ seq: 2 }], more: true });
      const cancel = { ...scope, runId: draft.runId, revision: 1, operationId: 'stop-work' };
      expect(await client.call('swarm/cancel', cancel)).toMatchObject({
        status: 'cancelled',
        revision: 2,
      });
      await expect(
        client.call('swarm/start', { ...cancel, operationId: 'late' }),
      ).rejects.toThrow();
      expect(await client.call('swarm/get', scope)).toMatchObject({
        status: 'cancelled',
        revision: 2,
      });
      expect(await client.call('lsp/diagnosticsGet', scope)).toEqual({
        items: [],
        errorCount: 0,
        warningCount: 0,
      });
      for (const permissionMode of ['plan', 'default'] as const)
        expect(
          await client.call('session/setPermissionMode', { ...scope, permissionMode }),
        ).toEqual({ permissionMode });
      if (loadBuiltinSqlite()) {
        for (const method of ['memory/indexStats', 'memory/indexRebuild'] as const)
          expect(await client.call(method, scope)).toMatchObject({ sessionCount: 1 });
      }
      const operationId = 'host-operation';
      const started = (await client.call('run/start', {
        sessionId: control.sessionId,
        streamEpoch: control.streamEpoch,
        controlEpoch: control.controlEpoch,
        clientOperationId: operationId,
        input: 'write through host',
      })) as { runId: string };

      // 工具审批 + 写盘 + 收口要走完整事务；Windows runner 上常超过默认 1 秒轮询窗口。
      await vi.waitFor(
        () => expect(events.some((event) => event.type === 'run_settled')).toBe(true),
        { timeout: 10_000 },
      );
      const settled = events.find((event) => event.type === 'run_settled')!;
      expect(settled.payload).toEqual({ outcome: 'completed' });
      expect(fs.readFileSync(path.join(root, 'host-proof.txt'), 'utf8')).toBe('host proof');
      expect(approvals).toHaveLength(1);
      expect(approvals[0]).toContain('host-proof.txt');
      expect(approvals[0]).not.toContain('host proof');

      const startedEvent = events.find((event) => event.type === 'tool_start')!;
      expect(startedEvent.payload.toolName).toBe('write_file');
      expect(startedEvent.payload.target).toContain('host-proof.txt');
      const finished = events.find((event) => event.type === 'tool_finish')!;
      expect(finished.payload).toMatchObject({ isError: false });
      const streamed = textOf(events);
      expect(streamed).toContain('[REDACTED]');
      expect(streamed).not.toContain(FIXTURE_KEY);
      expect(streamed).not.toContain(ENV_SENTINEL);

      const snapshot = (await client.call('session/snapshot', {
        sessionId: created.sessionId,
      })) as {
        history: Array<{ role: string; blocks: Array<{ kind: string; text: string }> }>;
      };
      expect(snapshot.history.map((message) => message.role)).toEqual([
        'user',
        'assistant',
        'tool',
        'assistant',
      ]);
      expect(
        snapshot.history.flatMap((message) => message.blocks).map((block) => block.kind),
      ).toEqual(expect.arrayContaining(['tool_use', 'tool_result']));
      expect(JSON.stringify(snapshot)).toContain('[REDACTED]');
      expect(JSON.stringify(snapshot)).not.toContain(FIXTURE_KEY);

      const requestsBeforeReplay = server.requests.length;
      const replay = (await client.call('run/start', {
        sessionId: control.sessionId,
        streamEpoch: control.streamEpoch,
        controlEpoch: control.controlEpoch,
        clientOperationId: operationId,
        input: 'write through host',
      })) as { runId: string };
      expect(replay.runId).toBe(started.runId);
      expect(server.requests).toHaveLength(requestsBeforeReplay);
      await expect(
        client.call('run/start', {
          sessionId: control.sessionId,
          streamEpoch: control.streamEpoch,
          controlEpoch: control.controlEpoch,
          clientOperationId: operationId,
          input: 'different input',
        }),
      ).rejects.toThrow(/OPERATION_CONFLICT/);
      expect(server.requests).toHaveLength(requestsBeforeReplay);

      expect(server.requests.filter((request) => request.protocol === 'responses')).toHaveLength(2);
      expect(server.pending()).toBe(0);
      assertNoEnvironmentCredential(server);
    } finally {
      await client.close();
      await peer.close();
      await serving;
      await host.shutdown();
      server.assertConsumed();
    }
  }, 20_000);
});
