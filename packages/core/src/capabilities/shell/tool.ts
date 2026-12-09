import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  cleanupManagedResults,
  fallbackToolResultsDirectory,
  recordManagedResult,
} from '../../context/managed-results.js';
import { isPathInside, toNativePhysicalPath } from '../../context/workspace.js';
import { KapibalaError } from '../../errors/index.js';
import { executionFingerprint } from '../../extensibility/logging/index.js';
import type { ShellScope } from '../security/permissions.js';
import { defineTool } from '../tools/index.js';
import type { Tool } from '../tools/index.js';
import type { ShellEnvironment } from './detect.js';
import {
  buildShellInterpreterArgs,
  confirmProcessTreeStopped,
  createNativeBashGroup,
  forceProcessTree,
  limitedShellEnvironment,
  stopProcessTree,
  utf8Prefix,
  waitForClose,
} from './process-tree.js';
import {
  type OsSandboxBackend,
  type SandboxDenialReason,
  type SandboxEscalationLevel,
  buildDefaultSandboxPolicy,
} from './sandbox-policy.js';
import { assessScriptTrust, computeScriptTargetDigest } from './script-trust.js';

const INLINE_LIMIT = 64 * 1024;
const FILE_LIMIT = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT = 120_000;
const MAX_TIMEOUT = 600_000;
const MAX_COMMAND_BYTES = 8 * 1024;

/** run_command 的输入；cwd 相对工作区根解析，timeout_ms 合法区间 1..600000，越界在执行前失败。 */
export interface RunCommandInput {
  [key: string]: unknown;
  command: string;
  cwd?: string;
  timeout_ms?: number;
  /** 为 `true` 时以后台受管句柄方式启动并立即返回 `{ handleId, status: 'running', logPath }`，不阻塞等待退出。 */
  run_in_background?: boolean;
  /** 可选沙箱提权档位：`network-only` 仅放宽网络仍保留文件隔离；`unsandboxed` 完全脱离沙箱。 */
  sandbox_escalation?: Exclude<SandboxEscalationLevel, 'none'>;
  /** 请求沙箱提权时的可读理由，供审批卡与审计事件记录。 */
  justification?: string;
}

/** 命令执行结果；output 只是内联前缀，完整输出超过内联上限的部分落盘为受管结果文件。后台模式额外携带 `handleId` / `status: 'running'` / `logPath`。 */
export interface CommandResult {
  /** 进程正常退出时的退出码；被信号终止或后台运行尚未退出时为 null。 */
  exitCode: number | null;
  /** stdout 与 stderr 交错合并的文本，最多前 64 KiB（按 UTF-8 字符边界截断）。 */
  output: string;
  /** output 并非全部输出的标志；超出内联上限的完整内容写入 outputFile。 */
  outputTruncated: boolean;
  /** 受管结果文件路径（全局目录 ~/.kapibala/tool-results/<项目哈希>/<会话>/；裸 SDK 退回系统临时目录），仅输出超过内联上限时存在。 */
  outputFile?: string;
  /** 结果文件触及 16 MiB 上限后被截断的标志。 */
  outputFileTruncated: boolean;
  /** 两个流产生的原始字节总数（不受截断影响），供进度与审计使用。 */
  outputBytes: number;
  shell: ShellEnvironment['kind'];
  /** 仅 `run_in_background: true` 启动时存在：当前会话内唯一不透明后台进程句柄（`proc_<8hex>`）。 */
  handleId?: string;
  /** 仅 `run_in_background: true` 启动时存在：后台进程启动瞬时状态。 */
  status?: 'running';
  /** 仅 `run_in_background: true` 启动时存在：后台进程流式输出日志路径。 */
  logPath?: string;
  /** 本次执行实际采用的 OS 内核沙箱后端标识。 */
  sandboxBackend?: string;
  /** 命令非零退出且命中 OS 内核沙箱拒绝特征时为 `true`，提示宿主按需触发分级提权审批。 */
  sandboxDenied?: boolean;
  /** 疑似沙箱拒绝的维度分类（network / filesystem / unknown）。 */
  sandboxDenialReason?: SandboxDenialReason;
}

function effectiveCwd(
  input: RunCommandInput,
  rootDir: string,
  defaultExecutionCwd?: string,
): string {
  const baseDir = defaultExecutionCwd ?? rootDir;
  const requested = input.cwd
    ? path.isAbsolute(input.cwd)
      ? input.cwd
      : path.resolve(baseDir, input.cwd)
    : baseDir;
  const real = toNativePhysicalPath(requested);
  if (!fs.existsSync(real) || !fs.statSync(real).isDirectory()) {
    throw new Error('Command working directory is not a directory');
  }
  if (!isPathInside(rootDir, real)) {
    throw new Error(`Command working directory escapes workspace: '${real}' outside '${rootDir}'`);
  }
  return real;
}

function effectiveTimeout(input: RunCommandInput): number {
  const timeout = input.timeout_ms ?? DEFAULT_TIMEOUT;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT) {
    throw new Error(`Command timeout must be 1-${MAX_TIMEOUT} ms`);
  }
  return timeout;
}

function validateCommand(input: RunCommandInput): void {
  if (
    typeof input.command !== 'string' ||
    input.command.trim().length === 0 ||
    Buffer.byteLength(input.command, 'utf8') > MAX_COMMAND_BYTES
  ) {
    throw new Error(`Command must be nonempty and at most ${MAX_COMMAND_BYTES} bytes`);
  }
}

/** 只绑定工作目录内直接引用的脚本路径及自身内容；组合命令仍只可单次批准。 */
function directScriptDigest(
  command: string,
  kind: ShellEnvironment['kind'],
  cwd: string,
): string | undefined {
  const bashLike = kind === 'bash' || kind === 'wsl';
  if (bashLike && command.includes('\\')) return undefined;
  const normalized = command.trim().replaceAll('\\', '/');
  const match = bashLike
    ? /^(?:bash )?\.\/([A-Za-z0-9_./-]+\.sh)$/.exec(normalized)
    : /^\.\/([A-Za-z0-9_./-]+\.ps1)$/i.exec(normalized);
  if (!match) return undefined;
  try {
    const script = toNativePhysicalPath(path.resolve(cwd, match[1]!));
    if (!isPathInside(cwd, script)) return undefined;
    const stat = fs.statSync(script);
    if (!stat.isFile() || stat.size > 1024 * 1024) return undefined;
    return createHash('sha256')
      .update(script)
      .update('\0')
      .update(fs.readFileSync(script))
      .digest('hex');
  } catch {
    return undefined;
  }
}

/** 使用固定解释器执行命令；超时和中止必须先处理进程树再返回。支持 `run_in_background` 异步句柄与 OS 内核沙箱包装。 */
export function createRunCommandTool(
  environment: ShellEnvironment,
  options?: { readonly sandboxBackend?: OsSandboxBackend },
): Tool<RunCommandInput, CommandResult> {
  return defineTool({
    name: 'run_command',
    description: `Run a ${
      environment.kind === 'wsl' ? 'bash (WSL)' : environment.kind
    } command as the current OS user. Pass run_in_background: true to start a long-running process under a session-scoped opaque handle (proc_<8hex>) without blocking; inspect logs with process_output, terminate with process_kill, or arm a process_exit watch. The file tool PathSandbox does not isolate this process or its network access.`,
    metadata: {
      source: 'builtin',
      permissions: ['fs:read', 'fs:write', 'exec', 'net:outbound', 'env:read'],
      dangerous: true,
      managesTimeout: true,
    },
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: `Command using ${
            environment.kind === 'wsl' ? 'bash' : environment.kind
          } syntax.`,
        },
        cwd: { type: 'string', description: 'Working directory; defaults to workspace root.' },
        timeout_ms: { type: 'integer', description: 'Timeout in milliseconds, maximum 600000.' },
        run_in_background: {
          type: 'boolean',
          description:
            'If true, launch in background under a session-owned opaque handle (proc_<8hex>) and return immediately without blocking.',
        },
        sandbox_escalation: {
          type: 'string',
          enum: ['network-only', 'unsandboxed'],
          description:
            'Optional sandbox escalation requested after a sandbox denial. network-only relaxes network while keeping filesystem isolation; unsandboxed runs outside the OS sandbox.',
        },
        justification: {
          type: 'string',
          description:
            'Short explanation shown in the approval prompt when requesting sandbox escalation.',
        },
      },
      required: ['command'],
    },
    approvalScope(input, rootDir, executionCwd?): ShellScope {
      validateCommand(input);
      const cwd = effectiveCwd(input, rootDir, executionCwd);
      const timeoutMs = effectiveTimeout(input);
      const scriptDigest = directScriptDigest(input.command, environment.kind, cwd);
      const scriptTrust = assessScriptTrust(input.command, cwd, rootDir, environment.kind);
      const scriptTargetDigest = computeScriptTargetDigest(
        input.command,
        cwd,
        rootDir,
        environment.kind,
      );
      const stat = fs.statSync(environment.executable);
      const executablePath = toNativePhysicalPath(environment.executable);
      const executableDigest = createHash('sha256')
        .update(JSON.stringify([executablePath, stat.size, stat.mtimeMs]))
        .digest('hex');
      const environmentDigest = createHash('sha256')
        .update(JSON.stringify(limitedShellEnvironment(environment.kind)))
        .digest('hex');
      const escalation: SandboxEscalationLevel = input.sandbox_escalation ?? 'none';
      return {
        command: input.command,
        interpreter: environment.kind,
        executablePath,
        cwd,
        executableDigest,
        ...(scriptDigest ? { scriptDigest } : {}),
        ...(scriptTrust ? { scriptTrust } : {}),
        ...(escalation !== 'none' ? { sandboxEscalation: escalation } : {}),
        executionFingerprint: executionFingerprint({
          command: input.command,
          shell: environment.kind,
          executable: executableDigest,
          cwd,
          environmentDigest,
          timeoutMs,
          outputLimitBytes: FILE_LIMIT,
          targetDigest: [
            scriptDigest ?? (typeof scriptTargetDigest === 'string' ? scriptTargetDigest : ''),
            escalation,
          ].join(':'),
        }),
      };
    },
    async execute(input, ctx): Promise<CommandResult> {
      const startedAt = Date.now();
      validateCommand(input);
      if (ctx.signal?.aborted) {
        throw new KapibalaError('Command aborted before start', {
          code: 'ABORTED',
          retryPolicy: 'after_user_action',
          safeMessage: 'Command was not started because the run was aborted',
        });
      }
      const workspaceRoot = ctx.workspaceRoot ?? ctx.rootDir;
      const cwd = effectiveCwd(input, workspaceRoot, ctx.executionCwd);
      const timeoutMs = effectiveTimeout(input);
      // 受管结果目录优先取宿主装配的全局会话桶；裸 SDK（无注入）退回系统临时目录。
      // 两种路径都不进用户项目目录，保证项目对 git 干净。
      const resultsDirectory = ctx.managedResultsDir ?? fallbackToolResultsDirectory();
      cleanupManagedResults(resultsDirectory);
      const nativeGroup = createNativeBashGroup(environment);
      const command = nativeGroup
        ? `printf '${nativeGroup.token}:%s\\n' "$$" >&2\n${input.command}`
        : input.command;

      const baseArgs = buildShellInterpreterArgs(environment, command);
      const baseEnv = limitedShellEnvironment(environment.kind);
      let spawnExecutable = environment.executable;
      let spawnArgs = baseArgs;
      let spawnEnv: Record<string, string | undefined> = baseEnv;
      let sandboxStdinPayload: string | undefined;
      let sandboxCleanup: (() => Promise<void>) | undefined;
      let activeSandbox: OsSandboxBackend | undefined;

      if (input.sandbox_escalation !== 'unsandboxed') {
        const backend = options?.sandboxBackend;
        const probe = await backend?.probe();
        // 只放开网络的授权始终要求文件隔离；Linux 缺少 Bubblewrap 时也必须显式失败。
        if (
          !probe?.available &&
          (input.sandbox_escalation === 'network-only' || backend?.kind === 'bwrap')
        ) {
          throw new KapibalaError('OS sandbox is required for this command', {
            code: 'SANDBOX_UNAVAILABLE',
            retryPolicy: 'after_user_action',
            dispatchOutcome: 'not_sent',
            safeMessage:
              backend?.kind === 'bwrap'
                ? 'Bubblewrap sandbox is unavailable. Install or enable bwrap before retrying.'
                : 'Network-only escalation requires an available filesystem sandbox.',
          });
        }
        if (backend && probe?.available) {
          const policy = buildDefaultSandboxPolicy(workspaceRoot, {
            network: input.sandbox_escalation === 'network-only' ? 'allowed' : 'denied',
          });
          const wrapped = await backend.wrapSpawn({
            executable: spawnExecutable,
            args: spawnArgs,
            cwd,
            env: spawnEnv,
            policy,
          });
          spawnExecutable = wrapped.executable;
          spawnArgs = wrapped.args;
          spawnEnv = wrapped.env;
          sandboxStdinPayload = wrapped.stdinPayload;
          sandboxCleanup = wrapped.cleanup;
          activeSandbox = backend;
        }
      }

      if (input.run_in_background === true) {
        if (!ctx.processRegistry) {
          await sandboxCleanup?.().catch(() => {});
          throw new KapibalaError('Background process registry unavailable', {
            code: 'PROCESS_REGISTRY_UNAVAILABLE',
            retryPolicy: 'never',
            safeMessage: '当前上下文未启用后台子进程登记表，无法使用 run_in_background。',
          });
        }
        const handle = ctx.processRegistry.spawn({
          command: input.command,
          cwd,
          executable: spawnExecutable,
          args: spawnArgs,
          env: spawnEnv,
          nativeGroup,
          logDir: resultsDirectory,
        });
        // 后台进程退出后释放沙箱临时资源（策略文件/包装脚本），避免长跑句柄泄漏。
        if (sandboxCleanup) {
          const cleanup = sandboxCleanup;
          ctx.processRegistry.onExit(handle.handleId, () => {
            void cleanup().catch(() => {});
          });
        }
        try {
          await ctx.onProcessSpawned?.();
        } catch {
          await ctx.processRegistry.kill(handle.handleId).catch(() => {});
          await sandboxCleanup?.().catch(() => {});
          throw new KapibalaError('Process started but spawn audit failed', {
            code: 'OUTCOME_UNKNOWN',
            retryPolicy: 'after_user_action',
            safeMessage: 'Command started but audit failed; outcome is unknown',
          });
        }
        return {
          exitCode: null,
          output: '',
          outputTruncated: false,
          outputFileTruncated: false,
          outputBytes: 0,
          handleId: handle.handleId,
          status: 'running',
          logPath: handle.logPath,
          shell: environment.kind,
          ...(activeSandbox ? { sandboxBackend: activeSandbox.kind } : {}),
        };
      }

      const child = spawn(spawnExecutable, spawnArgs, {
        cwd,
        env: spawnEnv,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio:
          sandboxStdinPayload !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      });
      if (sandboxStdinPayload !== undefined) {
        child.stdin?.end(sandboxStdinPayload);
      }
      const inline: Buffer[] = [];
      let inlineBytes = 0;
      let outputBytes = 0;
      let fileBytes = 0;
      let outputFile: string | undefined;
      let outputFileTruncated = false;
      let outputFailure = false;
      let lastProgressAt = startedAt;
      let descriptor: number | undefined;
      const collect = (chunk: Buffer): void => {
        outputBytes += chunk.length;
        if (outputFailure) return;
        if (inlineBytes < INLINE_LIMIT) {
          const part = chunk.subarray(0, INLINE_LIMIT - inlineBytes);
          inline.push(part);
          inlineBytes += part.length;
        }
        if (outputBytes > INLINE_LIMIT && descriptor === undefined) {
          const directory = resultsDirectory;
          fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
          outputFile = path.join(directory, `run-${randomUUID()}.txt`);
          descriptor = fs.openSync(outputFile, 'wx', 0o600);
          recordManagedResult(directory, outputFile, descriptor);
          const prefix = Buffer.concat(inline);
          fs.writeSync(descriptor, prefix);
          fileBytes = prefix.length;
          const remaining = chunk.subarray(
            Math.max(0, prefix.length - (outputBytes - chunk.length)),
          );
          const writable = utf8Prefix(remaining, FILE_LIMIT - fileBytes);
          if (writable.length > 0) fs.writeSync(descriptor, writable);
          fileBytes += writable.length;
          if (writable.length < remaining.length) outputFileTruncated = true;
        } else if (descriptor !== undefined && !outputFileTruncated) {
          const writable = utf8Prefix(chunk, FILE_LIMIT - fileBytes);
          if (writable.length > 0) fs.writeSync(descriptor, writable);
          fileBytes += writable.length;
          if (writable.length < chunk.length) outputFileTruncated = true;
        } else if (descriptor !== undefined) {
          outputFileTruncated = true;
        }
      };
      const onData = (chunk: Buffer): void => {
        try {
          collect(chunk);
        } catch {
          outputFailure = true;
          if (descriptor !== undefined) {
            try {
              fs.closeSync(descriptor);
            } catch {
              /* Storage failure is reported below. */
            }
            descriptor = undefined;
          }
        }
        const now = Date.now();
        if (now - lastProgressAt >= 250) {
          lastProgressAt = now;
          ctx.onProgress?.({ elapsedMs: now - startedAt, outputBytes });
        }
      };
      // 每个管道独立解码，避免跨 chunk 或 stdout/stderr 交错时拼坏 UTF-8 字符。
      // 非法输入也先规范为文本，再按 UTF-8 字节限流，避免替换符扩大模型输出。
      for (const stream of [child.stdout, child.stderr]) {
        const decoder = new StringDecoder('utf8');
        stream?.on('data', (chunk: Buffer) => {
          let text = decoder.write(chunk);
          if (stream === child.stderr && nativeGroup) text = nativeGroup.accept(text);
          if (text) onData(Buffer.from(text, 'utf8'));
        });
        stream?.once('end', () => {
          const text = decoder.end();
          if (text) onData(Buffer.from(text, 'utf8'));
        });
      }
      const close = new Promise<{ code: number | null }>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code) => resolve({ code }));
      });
      let closed = false;
      void close
        .finally(() => {
          closed = true;
        })
        .catch(() => {
          /* Main await handles spawn failures. */
        });
      try {
        await ctx.onProcessSpawned?.();
      } catch {
        if (nativeGroup) await waitForClose(nativeGroup.ready, 1000);
        stopProcessTree(child, nativeGroup);
        if (!(await waitForClose(close, 2000))) {
          forceProcessTree(child, nativeGroup);
          await waitForClose(close, 3000);
        }
        if (descriptor !== undefined) fs.closeSync(descriptor);
        throw new KapibalaError('Process started but spawn audit failed', {
          code: 'OUTCOME_UNKNOWN',
          retryPolicy: 'after_user_action',
          safeMessage: 'Command started but audit failed; outcome is unknown',
        });
      }
      let stopReason: 'timeout' | 'aborted' | undefined;
      let stopPromise: Promise<boolean> | undefined;
      const stop = (reason: 'timeout' | 'aborted'): void => {
        if (stopPromise) return;
        stopReason = reason;
        stopPromise = (async () => {
          if (nativeGroup) await waitForClose(nativeGroup.ready, 1000);
          const stopped = stopProcessTree(child, nativeGroup);
          if (await waitForClose(close, 2000)) {
            if (await confirmProcessTreeStopped(child, stopped, nativeGroup)) return true;
          }
          const forced = forceProcessTree(child, nativeGroup);
          if (!(await waitForClose(close, 3000))) return false;
          return confirmProcessTreeStopped(child, forced, nativeGroup);
        })();
      };
      const timer = setTimeout(() => stop('timeout'), timeoutMs);
      const progressTimer = setInterval(() => {
        const now = Date.now();
        if (now - lastProgressAt >= 500) {
          lastProgressAt = now;
          ctx.onProgress?.({ elapsedMs: now - startedAt, outputBytes });
        }
      }, 500);
      const onAbort = () => stop('aborted');
      if (ctx.signal?.aborted) onAbort();
      else ctx.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const outcome = await Promise.race([
          close.then((value) => ({ kind: 'closed' as const, value })),
          new Promise<{ kind: 'unknown' }>((resolve) => {
            const check = () => {
              if (closed) return;
              if (stopPromise)
                void stopPromise.then((confirmed) => {
                  if (!confirmed) resolve({ kind: 'unknown' });
                });
              else setTimeout(check, 10);
            };
            check();
          }),
        ]);
        if (outcome.kind === 'unknown') {
          throw new KapibalaError('Command process tree could not be confirmed stopped', {
            code: 'OUTCOME_UNKNOWN',
            retryPolicy: 'after_user_action',
            safeMessage: 'Command outcome is unknown; inspect the system before retrying',
          });
        }
        if (stopReason) {
          if (!(await stopPromise)) {
            throw new KapibalaError('Command process tree could not be confirmed stopped', {
              code: 'OUTCOME_UNKNOWN',
              retryPolicy: 'after_user_action',
              safeMessage: 'Command outcome is unknown; inspect the system before retrying',
            });
          }
          throw new KapibalaError(`Command ${stopReason}`, {
            code: stopReason === 'timeout' ? 'COMMAND_TIMEOUT' : 'ABORTED',
            retryPolicy: 'after_user_action',
            safeMessage: `Command ${stopReason}; process exit was observed`,
          });
        }
        if (outputFailure) {
          throw new KapibalaError('Command output storage failed', {
            code: 'OUTPUT_STORAGE_FAILED',
            retryPolicy: 'after_user_action',
            safeMessage: 'Command finished but its output could not be stored',
          });
        }
        const inlineBuffer = Buffer.concat(inline);
        // 内联缓冲可能止于多字节字符中间，只回填完整的 UTF-8 字符。
        const output = utf8Prefix(inlineBuffer, INLINE_LIMIT).toString('utf8');
        const denial = activeSandbox
          ? activeSandbox.classifyDenial(outcome.value.code, output.slice(-2048))
          : undefined;
        return {
          exitCode: outcome.value.code,
          output,
          outputTruncated: outputBytes > INLINE_LIMIT,
          ...(outputFile ? { outputFile } : {}),
          outputFileTruncated,
          outputBytes,
          shell: environment.kind,
          ...(activeSandbox ? { sandboxBackend: activeSandbox.kind } : {}),
          ...(denial?.denied ? { sandboxDenied: true, sandboxDenialReason: denial.reason } : {}),
        };
      } finally {
        clearTimeout(timer);
        clearInterval(progressTimer);
        ctx.signal?.removeEventListener('abort', onAbort);
        if (descriptor !== undefined) fs.closeSync(descriptor);
        await sandboxCleanup?.().catch(() => {});
      }
    },
  });
}
