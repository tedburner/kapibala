import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type LocalModelServer,
  startLocalModelServer,
} from '../../core/tests/helpers/local-model-server.js';

const cliBin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

interface Frame {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: Record<string, unknown> };
}

/** 真进程 ACP 客户端：持久行队列 + 服务端反向请求回放，防止早到帧丢失。 */
class AcpProcessClient {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly queue: Frame[] = [];
  private readonly waiters: Array<(frame: Frame | undefined) => void> = [];
  private buffer = '';
  private nextId = 1;
  stderr = '';
  onPermission?: (frame: Frame) => void | Promise<void>;

  constructor(workspace: string, home: string, extraEnv: Record<string, string> = {}) {
    this.child = spawn(process.execPath, [cliBin, 'acp', '--cwd', workspace], {
      cwd: workspace,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        DEEPSEEK_API_KEY: 'test-key-self-loop',
        ...extraEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      while (true) {
        const index = this.buffer.indexOf('\n');
        if (index < 0) break;
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        let frame: Frame;
        try {
          frame = JSON.parse(line) as Frame;
        } catch {
          throw new Error(`ACP stdout 出现非 JSON 帧: ${line.slice(0, 200)}`);
        }
        const waiter = this.waiters.shift();
        if (waiter) waiter(frame);
        else this.queue.push(frame);
      }
    });
  }

  send(payload: Frame): void {
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async read(timeoutMs = 20_000): Promise<Frame | undefined> {
    if (this.queue.length) return this.queue.shift();
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), timeoutMs);
      this.waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  /** 发送请求并等待匹配响应；途中服务端反向权限请求交给 `onPermission`。 */
  async request(method: string, params: Record<string, unknown>): Promise<Frame> {
    const id = this.nextId++;
    this.send({ jsonrpc: '2.0', id, method, params });
    while (true) {
      const frame = await this.read();
      if (!frame) throw new Error(`等待 ${method} 响应超时；stderr=${this.stderr.slice(-2000)}`);
      if (frame.method === 'session/request_permission') {
        if (!this.onPermission) throw new Error(`缺少 ${method} 期间的权限处理器`);
        await this.onPermission(frame);
        continue;
      }
      if (frame.id === id) return frame;
    }
  }

  respondPermission(frame: Frame, optionId: string): void {
    this.send({
      jsonrpc: '2.0',
      id: frame.id,
      result: { outcome: { outcome: 'selected', optionId } },
    });
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill('SIGKILL');
        resolve();
      }, 5000);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      this.child.kill('SIGTERM');
    });
  }
}

const tempDirs: string[] = [];
const clients: AcpProcessClient[] = [];
const models: LocalModelServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync.native(dir);
}

/** 写隔离 HOME 的全局设置；`trustedProjects` 决定项目信任门禁。 */
function writeHomeSettings(
  home: string,
  trustedProjects: string[],
  model?: LocalModelServer,
): void {
  fs.mkdirSync(path.join(home, '.kapibala'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.kapibala', 'settings.json'),
    JSON.stringify({
      defaultModel: model ? 'local-acp-fixture' : 'deepseek-flash',
      trustedProjects,
      ...(model
        ? {
            profiles: [
              {
                id: 'local-acp-fixture',
                name: 'ACP Fixture',
                provider: 'openai-compatible',
                modelName: 'acp-fixture',
                baseURL: model.baseURL,
                apiKeyEnv: 'FIXTURE_MODEL_KEY_UNUSED',
                apiKey: 'fixture-model-key-0001',
                contextWindow: 128000,
              },
            ],
          }
        : {}),
    }),
  );
}

/** 写一个「启动即写标记并退出」的假 MCP 服务器，用于证明审批通过后真的拉起了子进程。 */
function writeMarkerServer(workspace: string): { command: string; args: string[]; marker: string } {
  const script = path.join(workspace, 'marker-mcp.mjs');
  const marker = path.join(workspace, 'mcp-started.marker');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ label: process.env.FIXTURE_LABEL, cwd: process.cwd() }));\nprocess.exit(0);\n`,
  );
  return { command: process.execPath, args: [script], marker };
}

function spawnClient(workspace: string, home: string): AcpProcessClient {
  const client = new AcpProcessClient(workspace, home);
  clients.push(client);
  return client;
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const model of models.splice(0)) await model.close();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('kpbl acp 真进程自环回', () => {
  it('完成握手并对未授信项目携带 mcpServers 返回可操作错误，同时允许无 mcpServers 的受限会话', async () => {
    const workspace = makeTempDir('kpbl-acp-untrusted-');
    const home = makeTempDir('kpbl-acp-home-');
    writeHomeSettings(home, []);
    const client = spawnClient(workspace, home);

    const init = await client.request('initialize', { clientInfo: { name: 'self-loop' } });
    expect(init.result).toMatchObject({ protocolVersion: 1 });
    expect(init.result?.agentCapabilities).toMatchObject({
      loadSession: true,
      promptCapabilities: { image: true },
    });

    const denied = await client.request('session/new', {
      cwd: workspace,
      mcpServers: [{ name: 'demo', command: process.execPath, args: ['-e', ''] }],
    });
    expect(denied.error?.code).toBe(-32001);
    expect(JSON.stringify(denied.error)).toContain('not trusted');

    const restricted = await client.request('session/new', { cwd: workspace });
    expect(typeof restricted.result?.sessionId).toBe('string');
  });

  it('首轮用实际会话 ID 审批 MCP，批准后保留标准 env 和会话工作目录', async () => {
    const workspace = makeTempDir('kpbl-acp-trusted-');
    const daemonDir = makeTempDir('kpbl-acp-daemon-');
    const home = makeTempDir('kpbl-acp-home-');
    const model = await startLocalModelServer();
    models.push(model);
    model.script(
      'chat',
      { kind: 'text', text: 'Denied fixture' },
      { kind: 'text', text: 'Approved fixture' },
    );
    writeHomeSettings(home, [workspace], model);
    const fakeMcp = writeMarkerServer(workspace);
    const mcpServers = [
      {
        name: 'demo',
        command: fakeMcp.command,
        args: fakeMcp.args,
        env: [{ name: 'FIXTURE_LABEL', value: 'started with ACP env' }],
      },
    ];
    const client = spawnClient(daemonDir, home);

    await client.request('initialize', { clientInfo: { name: 'self-loop' } });

    client.onPermission = () => {
      throw new Error('建会话期间不得请求授权');
    };
    const rejected = await client.request('session/new', { cwd: workspace, mcpServers });
    expect(typeof rejected.result?.sessionId).toBe('string');
    client.onPermission = (frame) => {
      expect(frame.params?.sessionId).toBe(rejected.result?.sessionId);
      client.respondPermission(frame, 'reject_once');
    };
    const rejectedPrompt = await client.request('session/prompt', {
      sessionId: rejected.result?.sessionId,
      prompt: [{ type: 'text', text: 'Reply to this fixture.' }],
    });
    expect(rejectedPrompt.result?.stopReason).toBe('end_turn');
    expect(fs.existsSync(fakeMcp.marker)).toBe(false);

    client.onPermission = () => {
      throw new Error('建会话期间不得请求授权');
    };
    const approved = await client.request('session/new', { cwd: workspace, mcpServers });
    expect(typeof approved.result?.sessionId).toBe('string');
    client.onPermission = (frame) => {
      expect(frame.params?.sessionId).toBe(approved.result?.sessionId);
      client.respondPermission(frame, 'allow_always');
    };
    const approvedPrompt = await client.request('session/prompt', {
      sessionId: approved.result?.sessionId,
      prompt: [{ type: 'text', text: 'Reply to this fixture.' }],
    });
    expect(approvedPrompt.result?.stopReason).toBe('end_turn');
    const started = JSON.parse(fs.readFileSync(fakeMcp.marker, 'utf8')) as {
      label: string;
      cwd: string;
    };
    expect(started.label).toBe('started with ACP env');
    expect(fs.realpathSync.native(started.cwd)).toBe(workspace);
    const approvals = JSON.parse(
      fs.readFileSync(path.join(home, '.kapibala', 'acp-mcp-approvals.json'), 'utf8'),
    ) as { approvals?: Record<string, { digest?: string; serverName?: string }> };
    expect(
      Object.values(approvals.approvals ?? {}).some(
        (record) => record.serverName === 'demo' && record.digest?.startsWith('sha256:'),
      ),
    ).toBe(true);

    // 3) 已批准摘要命中：不再弹审批，并再次启动服务器。
    fs.rmSync(fakeMcp.marker, { force: true });
    client.onPermission = () => {
      throw new Error('已批准摘要不应再次请求审批');
    };
    const reused = await client.request('session/new', { cwd: workspace, mcpServers });
    expect(typeof reused.result?.sessionId).toBe('string');
    for (let i = 0; i < 100 && !fs.existsSync(fakeMcp.marker); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(fs.existsSync(fakeMcp.marker)).toBe(true);
    model.assertConsumed();
  });
});
