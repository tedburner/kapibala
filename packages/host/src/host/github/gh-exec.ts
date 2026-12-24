import { execFile } from 'node:child_process';

/** `gh` CLI 单次执行默认超时（20 秒）。 */
export const DEFAULT_GH_TIMEOUT_MS = 20_000;
/** `gh` CLI 输出字节上限（2 MiB）。 */
export const DEFAULT_GH_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

/** `gh` CLI 执行结果。 */
export interface GhExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly maxBufferExceeded?: boolean;
}

/** `gh` CLI 探测结果（是否已安装、是否已登录以及当前目录是否存在 GitHub remote）。 */
export interface GhCliProbeResult {
  readonly installed: boolean;
  readonly authenticated: boolean;
  readonly hasGitHubRemote?: boolean;
  readonly version?: string;
  readonly message?: string;
}

/** 清理 `gh` CLI 错误输出中的敏感凭据与裸绝对路径，并做长度截断。 */
export function sanitizeGhStderr(raw: string): string {
  return raw
    .replace(/https?:\/\/[^/\s@]+@[^\s]+/gi, 'https://[redacted]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '[redacted-token]')
    .replace(/Authorization:\s*[^\r\n]+/gi, 'Authorization: [redacted]')
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>')
    .replace(/(?:\/[A-Za-z0-9._-]+){3,}/g, '<path>')
    .trim()
    .slice(0, 400);
}

/** 可注入的 `gh` 命令执行函数签名（方便离线单测替换）。 */
export type GhExecFn = (
  args: readonly string[],
  options: { readonly cwd: string; readonly timeoutMs?: number },
) => Promise<GhExecResult>;

/**
 * 以 `shell: false` + 固定参数数组安全执行本机 `gh` CLI，杜绝命令注入。
 */
export const execGhCli: GhExecFn = (args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      'gh',
      [...args],
      {
        cwd: options.cwd,
        shell: false,
        timeout: options.timeoutMs ?? DEFAULT_GH_TIMEOUT_MS,
        maxBuffer: DEFAULT_GH_MAX_BUFFER_BYTES,
        windowsHide: true,
        env: {
          ...process.env,
          GH_PROMPT_DISABLED: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') {
            reject(new Error('未检测到本机 gh CLI，请先安装 GitHub CLI 并运行 gh auth login。'));
            return;
          }
          const maxBufferExceeded = code === 'ERR_CHILD_PROCESS_MAXBUFFER';
          resolve({
            stdout: String(stdout ?? ''),
            stderr: sanitizeGhStderr(String(stderr || error.message)),
            exitCode:
              typeof (error as { code?: unknown }).code === 'number'
                ? (error as { code: number }).code
                : 1,
            ...(maxBufferExceeded ? { maxBufferExceeded: true } : {}),
          });
          return;
        }
        resolve({
          stdout: String(stdout ?? ''),
          stderr: sanitizeGhStderr(String(stderr ?? '')),
          exitCode: 0,
        });
      },
    );
  });

/** 只读探测本机 `gh` CLI 安装与登录状态。 */
export async function probeGhStatus(
  cwd: string,
  execFn: GhExecFn = execGhCli,
): Promise<GhCliProbeResult> {
  try {
    const versionRes = await execFn(['--version'], { cwd, timeoutMs: 5_000 });
    if (versionRes.exitCode !== 0) {
      return { installed: false, authenticated: false, message: versionRes.stderr.trim() };
    }
    const version = versionRes.stdout.split(/\r?\n/)[0]?.trim();
    const authRes = await execFn(['auth', 'status'], { cwd, timeoutMs: 5_000 });
    const authenticated = authRes.exitCode === 0;
    let hasGitHubRemote: boolean | undefined;
    if (authenticated) {
      const repoRes = await execFn(['repo', 'view', '--json', 'nameWithOwner'], {
        cwd,
        timeoutMs: 5_000,
      }).catch(() => ({ stdout: '', stderr: '', exitCode: 1 }));
      hasGitHubRemote = repoRes.exitCode === 0;
    }
    return {
      installed: true,
      authenticated,
      ...(hasGitHubRemote !== undefined ? { hasGitHubRemote } : {}),
      version,
      ...(!authenticated ? { message: 'gh CLI 尚未登录，请运行 `gh auth login`。' } : {}),
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      installed: false,
      authenticated: false,
      message: sanitizeGhStderr(rawMsg),
    };
  }
}
