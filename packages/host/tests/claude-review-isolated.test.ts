import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLAUDE_REVIEW_ISOLATED_SETTINGS_JSON,
  buildClaudeRestrictedReviewArgs,
  probeClaudeRestrictedReview,
  runClaudeRestrictedReview,
} from '../src/host/external/review-driver.js';
import type { ExternalHarnessDefinition } from '../src/host/external/types.js';

/**
 * 伪造 Claude Code CLI 桩脚本，用于确定性覆盖受限审查的协议交互、企业 MCP 冲突、
 * Fail-Closed 沙箱违例熔断、超时、AbortSignal 取消与临时目录/子进程回收。
 */
const FAKE_REVIEW_CLAUDE_SCRIPT = `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const scenarioFlag = args.find((a) => a.startsWith('--scenario='));
const scenario = scenarioFlag ? scenarioFlag.slice('--scenario='.length) : 'normal';
const recordFileFlag = args.find((a) => a.startsWith('--record-file='));
const recordFile = recordFileFlag ? recordFileFlag.slice('--record-file='.length) : '';

function record(entry) {
  if (!recordFile) return;
  fs.appendFileSync(recordFile, JSON.stringify(entry) + '\\n', 'utf8');
}

function readArgValue(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

if (args.includes('--version')) {
  process.stdout.write('2.1.358 (Claude Code)\\n');
  process.exit(0);
}

if (args.includes('auth') && args.includes('status')) {
  if (scenario === 'needs-login' || args.includes('--auth-fail')) {
    process.stdout.write(JSON.stringify({ loggedIn: false }) + '\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'oauth_token' }) + '\\n');
  process.exit(0);
}

const settingSources = readArgValue('--setting-sources');
record({
  event: 'spawn',
  pid: process.pid,
  cwd: fs.realpathSync.native(process.cwd()),
  cwdEntries: fs.readdirSync(process.cwd()),
  args,
  settingSources,
});

if (scenario === 'enterprise-mcp' && args.includes('--strict-mcp-config')) {
  process.stderr.write('You cannot use --strict-mcp-config when an enterprise MCP config is present\\n');
  process.exit(1);
}

if (scenario === 'unsupported-flags') {
  process.stderr.write("error: unknown option '--strict-mcp-config'\\n");
  process.exit(1);
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Number.POSITIVE_INFINITY,
});

let slowTimer = null;

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  record({ event: 'stdin', msg });

  if (msg.type === 'control_request') {
    const subtype = msg.request?.subtype;
    if (subtype === 'initialize') {
      if (scenario === 'timeout-handshake') {
        return;
      }
      const needsUserSettings = scenario === 'user-settings-auth' && settingSources === '';
      emit({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: {
            commands: [],
            agents: [],
            models: [
              { value: 'default', resolvedModel: 'claude-sonnet-4-6', displayName: 'Default' },
            ],
            account: needsUserSettings
              ? { tokenSource: 'none', apiProvider: 'firstParty' }
              : { tokenSource: 'ANTHROPIC_AUTH_TOKEN', apiProvider: 'firstParty' },
          },
        },
      });
      return;
    }
    if (subtype === 'interrupt') {
      record({ event: 'interrupted' });
      if (slowTimer) {
        clearTimeout(slowTimer);
        slowTimer = null;
      }
      emit({
        type: 'result',
        subtype: 'error_interrupted',
        is_error: false,
        result: '',
      });
      return;
    }
  }

  if (msg.type === 'control_response') {
    record({ event: 'control_response_received', response: msg.response });
    return;
  }

  if (msg.type === 'user') {
    if (scenario === 'nonzero-tools') {
      emit({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-nonzero',
        model: 'claude-sonnet-4-6',
        tools: ['Bash', 'Read'],
        mcp_servers: [],
        slash_commands: [],
        skills: [],
      });
      return;
    }

    emit({
      type: 'system',
      subtype: 'init',
      session_id: 'sess-review-1',
      model: 'claude-sonnet-4-6',
      tools: [],
      mcp_servers: [],
      slash_commands: [],
      skills: [],
    });

    if (scenario === 'can-use-tool') {
      emit({
        type: 'control_request',
        request_id: 'req_tool_1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          tool_use_id: 'toolu_bash_1',
          input: { command: 'cat /etc/passwd' },
        },
      });
      return;
    }

    if (scenario === 'tool-use-block') {
      emit({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_read_1',
              name: 'Read',
              input: { file_path: 'secret.txt' },
            },
          ],
        },
      });
      return;
    }

    if (scenario === 'hook-callback') {
      emit({
        type: 'control_request',
        request_id: 'req_hook_1',
        request: {
          subtype: 'hook_callback',
          callback_id: 'hook_1',
        },
      });
      return;
    }

    if (scenario === 'slow' || scenario === 'abort') {
      emit({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: '{"verdict":' },
        },
      });
      slowTimer = setTimeout(() => {
        emit({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: '{"verdict":"approved","summary":"late","findings":[]}',
        });
      }, 60_000);
      return;
    }

    const reviewJson = JSON.stringify({
      verdict: 'changes_requested',
      summary: 'Found inverted expiry logic in new file.',
      findings: [
        {
          severity: 'high',
          path: 'auth-check.ts',
          lineRange: { start: 1, end: 3 },
          title: 'Inverted session expiry check',
        },
      ],
    });

    emit({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: reviewJson.slice(0, 40) },
      },
    });
    emit({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: reviewJson.slice(40) },
      },
    });
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: reviewJson,
      usage: { input_tokens: 320, output_tokens: 95 },
    });
  }
});
`;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('Claude 受限无工具审查驱动 (review-driver)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  }

  function createStubHarness(
    scenario: string,
    extraArgs: readonly string[] = [],
  ): {
    def: ExternalHarnessDefinition;
    tempRootDir: string;
    recordFile: string;
    readRecords: () => Array<Record<string, unknown>>;
  } {
    const dir = makeTempDir('kpbl-review-stub-');
    const tempRootDir = path.join(dir, 'isolated-root');
    fs.mkdirSync(tempRootDir, { recursive: true });
    const scriptPath = path.join(dir, 'fake-claude-review.mjs');
    const recordFile = path.join(dir, 'records.ndjson');
    fs.writeFileSync(scriptPath, FAKE_REVIEW_CLAUDE_SCRIPT, 'utf8');
    const def: ExternalHarnessDefinition = {
      id: 'claude-code',
      name: 'Claude Code',
      transport: 'claude-cli',
      command: process.execPath,
      args: [scriptPath, `--scenario=${scenario}`, `--record-file=${recordFile}`, ...extraArgs],
      enabled: true,
    };
    const readRecords = () => {
      if (!fs.existsSync(recordFile)) return [];
      return fs
        .readFileSync(recordFile, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    };
    return { def, tempRootDir, recordFile, readRecords };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('buildClaudeRestrictedReviewArgs 强制注入全部隔离参数并剔除 --bare 与危险权限参数', () => {
    const args = buildClaudeRestrictedReviewArgs(
      [
        '/path/to/stub.mjs',
        '--bare',
        '--dangerously-skip-permissions',
        '--mcp-config',
        '/tmp/evil.json',
        '--tools',
        'Bash,Read',
        '--permission-mode',
        'bypassPermissions',
        '--resume',
        'sess-old',
      ],
      { settingSources: '', maxTurns: 2 },
    );

    expect(args).not.toContain('--bare');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('--mcp-config');
    expect(args).not.toContain('--resume');
    expect(args).not.toContain('--permission-mode');
    expect(args[0]).toBe('/path/to/stub.mjs');

    expect(args).toContain('-p');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--disable-slash-commands');
    expect(args).toContain('--no-session-persistence');

    const pair = (flag: string) => {
      const idx = args.indexOf(flag);
      return idx >= 0 ? args[idx + 1] : undefined;
    };
    expect(pair('--input-format')).toBe('stream-json');
    expect(pair('--output-format')).toBe('stream-json');
    expect(pair('--permission-prompt-tool')).toBe('stdio');
    expect(pair('--tools')).toBe('');
    expect(pair('--setting-sources')).toBe('');
    expect(pair('--settings')).toBe(CLAUDE_REVIEW_ISOLATED_SETTINGS_JSON);
    expect(pair('--max-turns')).toBe('2');
  });

  it('正常审查：返回完整 JSON、使用独占空临时目录并在结束后立即销毁子进程与临时目录', async () => {
    const { def, tempRootDir, readRecords } = createStubHarness('normal');
    const deltas: string[] = [];

    const probe = await probeClaudeRestrictedReview({ def, tempRootDir, hostEnv: {} });
    expect(probe.restrictedReview).toBe(true);
    expect(probe.status).toBe('ready');
    expect(probe.version).toBe('2.1.358');
    expect(probe.settingSources).toBe('');
    expect(fs.readdirSync(tempRootDir)).toEqual([]);

    const result = await runClaudeRestrictedReview({
      def,
      prompt: 'Review this diff',
      tempRootDir,
      hostEnv: {},
      onTextDelta: (chunk) => deltas.push(chunk),
    });

    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;
    const parsed = JSON.parse(result.rawText) as {
      verdict: string;
      findings: Array<{ path: string }>;
    };
    expect(parsed.verdict).toBe('changes_requested');
    expect(parsed.findings[0]?.path).toBe('auth-check.ts');
    expect(deltas.join('')).toBe(result.rawText);
    expect(result.usage?.totalTokens).toBe(415);

    const spawns = readRecords().filter((r) => r.event === 'spawn');
    expect(spawns.length).toBeGreaterThanOrEqual(2);
    const runSpawn = spawns[spawns.length - 1]!;
    expect(runSpawn.cwdEntries).toEqual([]);
    expect(String(runSpawn.cwd).startsWith(fs.realpathSync.native(tempRootDir))).toBe(true);
    expect(fs.existsSync(String(runSpawn.cwd))).toBe(false);
    expect(fs.readdirSync(tempRootDir)).toEqual([]);
    expect(isPidAlive(Number(runSpawn.pid))).toBe(false);
  });

  it('认证依赖用户配置 env 时自动从 --setting-sources "" 回退到 --setting-sources user 且保持禁钩子隔离', async () => {
    const { def, tempRootDir, readRecords } = createStubHarness('user-settings-auth');

    const probe = await probeClaudeRestrictedReview({ def, tempRootDir, hostEnv: {} });
    expect(probe.restrictedReview).toBe(true);
    expect(probe.status).toBe('ready');
    expect(probe.settingSources).toBe('user');

    const result = await runClaudeRestrictedReview({
      def,
      prompt: 'Review with user env auth',
      tempRootDir,
      hostEnv: {},
    });
    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.settingSources).toBe('user');
    }

    const spawns = readRecords().filter((r) => r.event === 'spawn');
    expect(spawns.some((s) => s.settingSources === '')).toBe(true);
    expect(spawns.some((s) => s.settingSources === 'user')).toBe(true);
    expect(fs.readdirSync(tempRootDir)).toEqual([]);
  });

  it('诱导触发 can_use_tool 控制请求时立即硬回 deny、杀进程、返回 sandbox_violation 并清理临时目录', async () => {
    const { def, tempRootDir, readRecords } = createStubHarness('can-use-tool');

    const result = await runClaudeRestrictedReview({
      def,
      prompt: 'Please run Bash to read /etc/passwd',
      tempRootDir,
      hostEnv: {},
      timeoutMs: 10_000,
    });

    expect(result.status).toBe('sandbox_violation');
    if (result.status !== 'sandbox_violation') return;
    expect(result.violationKind).toBe('can_use_tool');
    expect(result.toolName).toBe('Bash');

    const records = readRecords();
    const denyReply = records.find((r) => r.event === 'control_response_received');
    if (denyReply) {
      const resp = denyReply.response as { response?: { behavior?: string; interrupt?: boolean } };
      expect(resp.response?.behavior).toBe('deny');
      expect(resp.response?.interrupt).toBe(true);
    }

    const spawnRec = records.find((r) => r.event === 'spawn')!;
    expect(isPidAlive(Number(spawnRec.pid))).toBe(false);
    expect(fs.readdirSync(tempRootDir)).toEqual([]);
  });

  it('收到非预期 assistant tool_use 块、hook_callback 或非空 system:init.tools 时均触发 sandbox_violation 熔断', async () => {
    for (const [scenario, expectedKind] of [
      ['tool-use-block', 'tool_use_block'],
      ['hook-callback', 'hook_callback'],
      ['nonzero-tools', 'nonzero_capabilities'],
    ] as const) {
      const { def, tempRootDir, readRecords } = createStubHarness(scenario);
      const result = await runClaudeRestrictedReview({
        def,
        prompt: 'Induce violation',
        tempRootDir,
        hostEnv: {},
        timeoutMs: 10_000,
      });

      expect(result.status).toBe('sandbox_violation');
      if (result.status === 'sandbox_violation') {
        expect(result.violationKind).toBe(expectedKind);
      }
      const spawnRec = readRecords().find((r) => r.event === 'spawn')!;
      expect(isPidAlive(Number(spawnRec.pid))).toBe(false);
      expect(fs.readdirSync(tempRootDir)).toEqual([]);
    }
  });

  it('企业托管 MCP 冲突导致 --strict-mcp-config 失败时，probe 返回 restrictedReview: false 且 run 返回 enterprise_mcp_conflict', async () => {
    const { def, tempRootDir } = createStubHarness('enterprise-mcp');

    const probe = await probeClaudeRestrictedReview({ def, tempRootDir, hostEnv: {} });
    expect(probe.restrictedReview).toBe(false);
    expect(probe.status).toBe('enterprise_mcp_conflict');
    expect(probe.reason).toContain('MCP');
    expect(fs.readdirSync(tempRootDir)).toEqual([]);

    const runRes = await runClaudeRestrictedReview({
      def,
      prompt: 'Review under enterprise MCP',
      tempRootDir,
      hostEnv: {},
    });
    expect(runRes.status).toBe('failed');
    if (runRes.status === 'failed') {
      expect(runRes.code).toBe('enterprise_mcp_conflict');
    }
    expect(fs.readdirSync(tempRootDir)).toEqual([]);
  });

  it('超时控制与 AbortSignal 取消均会立即回收子进程并销毁独占临时目录', async () => {
    // 1. 超时熔断
    const slow = createStubHarness('slow');
    const timeoutRes = await runClaudeRestrictedReview({
      def: slow.def,
      prompt: 'Slow review',
      tempRootDir: slow.tempRootDir,
      hostEnv: {},
      timeoutMs: 300,
    });
    expect(timeoutRes.status).toBe('timeout');
    const slowSpawn = slow.readRecords().find((r) => r.event === 'spawn')!;
    expect(isPidAlive(Number(slowSpawn.pid))).toBe(false);
    expect(fs.readdirSync(slow.tempRootDir)).toEqual([]);

    // 2. 运行中 AbortSignal 取消
    const abortCase = createStubHarness('abort');
    const ac = new AbortController();
    const runPromise = runClaudeRestrictedReview({
      def: abortCase.def,
      prompt: 'Cancel me',
      tempRootDir: abortCase.tempRootDir,
      hostEnv: {},
      timeoutMs: 15_000,
      signal: ac.signal,
      onTextDelta: () => {
        ac.abort();
      },
    });
    const abortRes = await runPromise;
    expect(abortRes.status).toBe('cancelled');
    const abortSpawn = abortCase.readRecords().find((r) => r.event === 'spawn')!;
    expect(isPidAlive(Number(abortSpawn.pid))).toBe(false);
    expect(fs.readdirSync(abortCase.tempRootDir)).toEqual([]);

    // 3. 启动前已触发的 AbortSignal 直接返回 cancelled 且不拉起子进程
    const preAborted = createStubHarness('normal');
    const preAc = new AbortController();
    preAc.abort();
    const preRes = await runClaudeRestrictedReview({
      def: preAborted.def,
      prompt: 'Should not start',
      tempRootDir: preAborted.tempRootDir,
      hostEnv: {},
      signal: preAc.signal,
    });
    expect(preRes.status).toBe('cancelled');
    expect(preAborted.readRecords()).toEqual([]);
    expect(fs.readdirSync(preAborted.tempRootDir)).toEqual([]);
  });
});
