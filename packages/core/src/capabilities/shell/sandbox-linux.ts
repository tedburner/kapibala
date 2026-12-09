import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  OsSandboxBackend,
  OsSandboxPolicy,
  OsSandboxProbeResult,
  SandboxDenialReason,
  WrappedSandboxSpawn,
} from './sandbox-policy.js';

const BWRAP_CANDIDATES = ['/usr/bin/bwrap', '/bin/bwrap'];
const PROBE_TIMEOUT_MS = 10_000;

function resolveBwrapBinary(): string | undefined {
  for (const candidate of BWRAP_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * 构造 Linux Bubblewrap（`bwrap`）启动参数。
 *
 * 安全红线：
 * - `network: 'denied'` 与 `network: 'loopback'` 均强制传入 `--unshare-net`（绝不省略以防暴露宿主网络）；
 * - 对缺失的硬禁路径通过 `--ro-bind /dev/null <file>` 或 `--tmpfs <dir> --remount-ro <dir>` 预先封堵；
 * - 精确遮蔽 `deniedReadPaths` 后再绑定 `writableRoots`，保证当前受管 Worktree 可正常读写。
 */
export function buildBwrapArgs(input: {
  executable: string;
  args: readonly string[];
  cwd: string;
  policy: OsSandboxPolicy;
}): string[] {
  const bwrapArgs: string[] = [
    '--die-with-parent',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
  ];

  // 绝不为 loopback 撤销 --unshare-net：bwrap 在隔离命名空间内自带 lo，不会暴露宿主网络。
  if (input.policy.network !== 'allowed') {
    bwrapArgs.push('--unshare-net');
  }

  // 显式开放可写根（含受管工作区或 ~/.kapibala/worktrees/<bucket> 与受管临时目录）。
  // 必须先于 deniedReadPaths 挂载，防止工作区根为 $HOME 等祖先目录时 --bind 覆盖敏感路径遮蔽。
  for (const root of input.policy.writableRoots) {
    if (fs.existsSync(root)) {
      bwrapArgs.push('--bind', root, root);
    }
  }

  // 遮蔽高敏禁读路径（仅处理磁盘上已存在的目标，避免污染无关目录）。
  for (const deniedPath of input.policy.deniedReadPaths) {
    try {
      const stat = fs.lstatSync(deniedPath);
      if (stat.isDirectory()) {
        bwrapArgs.push('--tmpfs', deniedPath);
      } else {
        bwrapArgs.push('--ro-bind', '/dev/null', deniedPath);
      }
    } catch {
      /* 不存在的敏感目录无需挂遮蔽。 */
    }
  }

  // 强制保护子路径降级只读，并对缺失的硬禁路径预先封堵防止新建。
  for (const protectedPath of input.policy.protectedReadOnlyPaths) {
    const parentExists = fs.existsSync(path.dirname(protectedPath));
    if (!parentExists) continue;
    try {
      fs.lstatSync(protectedPath);
      bwrapArgs.push('--ro-bind', protectedPath, protectedPath);
    } catch {
      // 缺失的硬禁路径：目录类挂只读空 tmpfs，文件类（如 .env / .git/config）挂 /dev/null 只读占位。
      const looksLikeFile =
        path.basename(protectedPath).startsWith('.env') ||
        path.basename(protectedPath) === 'config';
      if (looksLikeFile) {
        bwrapArgs.push('--ro-bind', '/dev/null', protectedPath);
      } else {
        bwrapArgs.push('--tmpfs', protectedPath, '--remount-ro', protectedPath);
      }
    }
  }

  bwrapArgs.push('--chdir', input.cwd, '--', input.executable, ...input.args);
  return bwrapArgs;
}

/** 识别 Linux Bubblewrap 拒绝特征并区分网络与文件系统维度。 */
export function classifyBwrapDenial(
  exitCode: number | null,
  stderrTail: string,
): { denied: boolean; reason: SandboxDenialReason } {
  if (exitCode === 0) return { denied: false, reason: 'unknown' };
  const lower = stderrTail.toLowerCase();
  if (
    lower.includes('network is unreachable') ||
    lower.includes('could not resolve host') ||
    lower.includes('temporary failure in name resolution') ||
    lower.includes('eai_again') ||
    lower.includes('enetunreach')
  ) {
    return { denied: true, reason: 'network' };
  }
  if (
    lower.includes('read-only file system') ||
    lower.includes('erofs') ||
    lower.includes('permission denied') ||
    lower.includes('operation not permitted') ||
    lower.includes('eperm')
  ) {
    return { denied: true, reason: 'filesystem' };
  }
  return { denied: false, reason: 'unknown' };
}

/** Linux 原生 Bubblewrap（`bwrap`）纯 TS 零依赖沙箱后端。 */
export class LinuxBwrapBackend implements OsSandboxBackend {
  readonly kind = 'bwrap' as const;
  readonly supportsNetworkIsolation = true;
  private cachedProbe?: OsSandboxProbeResult;

  async probe(): Promise<OsSandboxProbeResult> {
    if (this.cachedProbe) return this.cachedProbe;
    if (process.platform !== 'linux') {
      return {
        available: false,
        kind: 'bwrap',
        supportsNetworkIsolation: true,
        reason: 'unsupported_platform',
      };
    }
    const bwrap = resolveBwrapBinary();
    if (!bwrap) {
      this.cachedProbe = {
        available: false,
        kind: 'bwrap',
        supportsNetworkIsolation: true,
        reason: 'bwrap_not_installed',
      };
      return this.cachedProbe;
    }

    return new Promise<OsSandboxProbeResult>((resolve) => {
      execFile(
        bwrap,
        [
          '--ro-bind',
          '/',
          '/',
          '--dev',
          '/dev',
          '--proc',
          '/proc',
          '--unshare-net',
          '--',
          '/bin/true',
        ],
        { timeout: PROBE_TIMEOUT_MS },
        (error, _stdout, stderr) => {
          if (!error) {
            this.cachedProbe = {
              available: true,
              kind: 'bwrap',
              supportsNetworkIsolation: true,
            };
            resolve(this.cachedProbe);
            return;
          }
          const killed = Boolean((error as { killed?: boolean }).killed);
          const reason = killed
            ? 'probe_timeout'
            : /user namespace|clone_newuser|operation not permitted/i.test(stderr)
              ? 'user_namespace_disabled'
              : 'bwrap_probe_failed';
          const result: OsSandboxProbeResult = {
            available: false,
            kind: 'bwrap',
            supportsNetworkIsolation: true,
            reason,
          };
          if (!killed) this.cachedProbe = result;
          resolve(result);
        },
      );
    });
  }

  async wrapSpawn(input: {
    executable: string;
    args: readonly string[];
    cwd: string;
    env: Record<string, string | undefined>;
    policy: OsSandboxPolicy;
  }): Promise<WrappedSandboxSpawn> {
    const bwrap = resolveBwrapBinary();
    if (!bwrap) {
      throw new Error('SANDBOX_UNAVAILABLE: bwrap is not installed on this Linux host');
    }
    fs.mkdirSync(input.policy.sessionTempDir, { recursive: true, mode: 0o700 });
    return {
      executable: bwrap,
      args: buildBwrapArgs(input),
      env: {
        ...input.env,
        TMPDIR: input.policy.sessionTempDir,
        TEMP: input.policy.sessionTempDir,
        TMP: input.policy.sessionTempDir,
      },
    };
  }

  classifyDenial(
    exitCode: number | null,
    stderrTail: string,
  ): { denied: boolean; reason: SandboxDenialReason } {
    return classifyBwrapDenial(exitCode, stderrTail);
  }
}
