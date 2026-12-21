import { spawn } from 'node:child_process';

/** 必须从继承环境中大小写不敏感剥离的敏感 Git 与运行时注入变量集合。 */
const SCRUBBED_ENV_KEYS_UPPER = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_QUARANTINE_PATH',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
  'GIT_NAMESPACE',
  'GIT_CEILING_DIRECTORIES',
  'NODE_OPTIONS',
  'ELECTRON_RUN_AS_NODE',
]);

/**
 * 构造供 `git` 子进程使用的洁净环境变量表。
 *
 * 前置约束：`overrides` 在清洗完成后叠加（如显式传入临时 `GIT_INDEX_FILE`），不会被误剥离；
 */
export function buildGitEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  overrides?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SCRUBBED_ENV_KEYS_UPPER.has(key.toUpperCase())) continue;
    clean[key] = value;
  }
  clean.GIT_TERMINAL_PROMPT = '0';
  clean.GIT_ASKPASS = '';
  clean.SSH_ASKPASS = '';
  clean.GCM_INTERACTIVE = 'never';
  clean.LC_ALL = 'C';
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete clean[key];
      } else {
        clean[key] = value;
      }
    }
  }
  return clean;
}

/**
 * 宿主 `git` 子进程调用配置：
 * 传入 `--work-tree <executionRoot>` 的命令必须显式将 `cwd` 设为 `<executionRoot>` 以防子目录 `prefix` 偏移，
 * 裸仓命令则应显式传入 `sideGitDir` 或 `os.tmpdir()` 以防进程当前目录已被删除。
 */
export interface RunGitOptions {
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly input?: Buffer | string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly envOverrides?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** 允许的非零退出码集合（如 `check-ignore` 无命中时返回 1）；未列出的非零码抛调用域指定的错误。 */
  readonly allowedExitCodes?: readonly number[];
  /** 标准输出最大采集字节上限；超出后立即中止读取并终止子进程（用于超大单文件 Patch 流式限流）。 */
  readonly maxStdoutBytes?: number;
}

/** 宿主 `git` 子进程原始二进制输出与流截断标记；达 `maxStdoutBytes` 提前终止时 `stdoutTruncated` 为 `true`。 */
export interface RunGitResult {
  readonly exitCode: number;
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
}

/** 两类仓库共用限流与取消逻辑。调用方保留各自的错误类型、身份和参数显示范围。 */
export async function executeGit(
  options: RunGitOptions,
  command: string,
  failure: (message: string, reason?: 'unavailable' | 'timeout') => Error,
): Promise<RunGitResult> {
  if (options.signal?.aborted) {
    throw failure('Git command aborted before spawn');
  }

  const fullArgs =
    process.platform === 'win32'
      ? ['-c', 'core.longpaths=true', ...options.args]
      : [...options.args];
  const env = buildGitEnv(options.baseEnv, options.envOverrides);
  const allowed = new Set(options.allowedExitCodes ?? [0]);

  return new Promise<RunGitResult>((resolve, reject) => {
    const child = spawn('git', fullArgs, {
      cwd: options.cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort);
      }
      fn();
    };

    const killChild = () => {
      try {
        child.kill();
      } catch {
        /* 进程已退出时忽略。 */
      }
    };

    const timer =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killChild();
          }, options.timeoutMs)
        : undefined;

    const onAbort = options.signal
      ? () => {
          aborted = true;
          killChild();
        }
      : undefined;

    if (options.signal && onAbort) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err: NodeJS.ErrnoException) => {
      finish(() => {
        if (err.code === 'ENOENT') {
          reject(failure('Git executable not found', 'unavailable'));
          return;
        }
        reject(failure(`Failed to spawn git: ${err.message}`));
      });
    });

    child.stdout.on('data', (chunk: Buffer) => {
      if (options.maxStdoutBytes !== undefined && stdoutBytes >= options.maxStdoutBytes) {
        stdoutTruncated = true;
        killChild();
        return;
      }
      if (
        options.maxStdoutBytes !== undefined &&
        stdoutBytes + chunk.length > options.maxStdoutBytes
      ) {
        const remain = options.maxStdoutBytes - stdoutBytes;
        stdoutChunks.push(chunk.subarray(0, remain));
        stdoutBytes += remain;
        stdoutTruncated = true;
        killChild();
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes < 16 * 1024) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.stdin.on('error', () => {
      /* 子进程提前关闭管道时由 close 事件统一收敛退出状态，避免 EPIPE 未捕获崩溃。 */
    });

    child.stdin.end(options.input);

    child.on('close', (code) => {
      finish(() => {
        if (timedOut) {
          reject(failure(`Git command timed out after ${options.timeoutMs}ms`, 'timeout'));
          return;
        }
        if (aborted) {
          reject(failure('Git command aborted'));
          return;
        }
        const stdout = Buffer.concat(stdoutChunks, stdoutBytes);
        if (stdoutTruncated) {
          resolve({ exitCode: 0, stdout, stderr: '', stdoutTruncated: true });
          return;
        }
        const exitCode = code ?? 1;
        const stderr = Buffer.concat(stderrChunks, stderrBytes).toString('utf8').trim();
        if (!allowed.has(exitCode)) {
          reject(
            failure(`git ${command} exited with code ${exitCode}${stderr ? `: ${stderr}` : ''}`),
          );
          return;
        }
        resolve({ exitCode, stdout, stderr, stdoutTruncated: false });
      });
    });
  });
}

/** 解析 `-z` 输出的 NUL 分隔 UTF-8 路径流，自动过滤尾随空项。 */
export function splitNulStrings(buffer: Buffer): string[] {
  if (buffer.length === 0) return [];
  const raw = buffer.toString('utf8');
  const parts = raw.split('\0');
  if (parts.at(-1) === '') parts.pop();
  return parts;
}

/**
 * 在 UTF-8 码点边界安全裁剪二进制 Buffer，绝不切裂多字节字符产生 `U+FFFD` 乱码。
 *
 * 算法：若 `buf[maxBytes]` 为 UTF-8 续字节（`0b10xxxxxx`），向前回退至该多字节字符的首字节前截断。
 */
export function truncateUtf8Safe(
  buf: Buffer,
  maxBytes: number,
): { readonly text: string; readonly byteLength: number; readonly truncated: boolean } {
  if (buf.length <= maxBytes) {
    return { text: buf.toString('utf8'), byteLength: buf.length, truncated: false };
  }
  if (maxBytes <= 0) {
    return { text: '', byteLength: 0, truncated: true };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end);
  return {
    text: sliced.toString('utf8'),
    byteLength: sliced.length,
    truncated: true,
  };
}
