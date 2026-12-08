import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type {
  OsSandboxBackend,
  OsSandboxPolicy,
  OsSandboxProbeResult,
  SandboxDenialReason,
  WrappedSandboxSpawn,
} from './sandbox-policy.js';

const SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec';
const PROBE_TIMEOUT_MS = 10_000;

function escapeSbplString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

/**
 * 将 `OsSandboxPolicy` 编译为最小 macOS Seatbelt（SBPL）规则文本。
 *
 * 规则顺序约束：
 * - SBPL 遵循后声明优先（last-match-wins）；
 * - 先放行基础只读系统目录、进程派生与 `writableRoots` 写入，再追加 `protectedReadOnlyPaths` 禁写
 *   （原生覆盖尚不存在的硬禁路径）与 `deniedReadPaths` 禁读。
 */
export function compileSeatbeltProfile(policy: OsSandboxPolicy): string {
  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target self))',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow ipc-posix-shm)',
    '(allow file-read*)',
    '(allow file-ioctl)',
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (subpath "/dev/fd"))',
  ];

  if (policy.network === 'allowed') {
    lines.push('(allow network*)');
  } else if (policy.network === 'loopback') {
    lines.push('(allow network-inbound (local ip "localhost:*"))');
    lines.push('(allow network-outbound (remote ip "localhost:*"))');
    lines.push('(allow network-bind (local ip "localhost:*"))');
  }

  for (const root of policy.writableRoots) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(root)}"))`);
  }

  // 后声明优先：硬禁写路径覆盖可写工作区根（含尚未创建的路径）。
  for (const protectedPath of policy.protectedReadOnlyPaths) {
    const escaped = escapeSbplString(protectedPath);
    lines.push(`(deny file-write* (literal "${escaped}") (subpath "${escaped}"))`);
  }

  // 后声明优先：精确枚举的高敏凭据目录禁止读取。
  for (const deniedPath of policy.deniedReadPaths) {
    const escaped = escapeSbplString(deniedPath);
    lines.push(`(deny file-read* (literal "${escaped}") (subpath "${escaped}"))`);
  }

  return lines.join('\n');
}

/** 识别 macOS Seatbelt 拒绝特征并区分网络与文件系统维度。 */
export function classifySeatbeltDenial(
  exitCode: number | null,
  stderrTail: string,
): { denied: boolean; reason: SandboxDenialReason } {
  if (exitCode === 0) return { denied: false, reason: 'unknown' };
  const lower = stderrTail.toLowerCase();
  if (
    lower.includes('network is unreachable') ||
    lower.includes('could not resolve host') ||
    lower.includes('eai_again') ||
    lower.includes('enotfound') ||
    lower.includes('network-outbound') ||
    lower.includes("can't assign requested address")
  ) {
    return { denied: true, reason: 'network' };
  }
  if (
    lower.includes('operation not permitted') ||
    lower.includes('sandbox:') ||
    lower.includes('eperm') ||
    lower.includes('read-only file system') ||
    lower.includes('erofs')
  ) {
    return { denied: true, reason: 'filesystem' };
  }
  return { denied: false, reason: 'unknown' };
}

/** macOS 原生 Seatbelt（`sandbox-exec`）纯 TS 零依赖沙箱后端。 */
export class DarwinSeatbeltBackend implements OsSandboxBackend {
  readonly kind = 'seatbelt' as const;
  readonly supportsNetworkIsolation = true;
  private cachedProbe?: OsSandboxProbeResult;

  async probe(): Promise<OsSandboxProbeResult> {
    if (this.cachedProbe) return this.cachedProbe;
    if (process.platform !== 'darwin') {
      return {
        available: false,
        kind: 'seatbelt',
        supportsNetworkIsolation: true,
        reason: 'unsupported_platform',
      };
    }
    if (!fs.existsSync(SANDBOX_EXEC_BIN)) {
      this.cachedProbe = {
        available: false,
        kind: 'seatbelt',
        supportsNetworkIsolation: true,
        reason: 'sandbox_exec_not_found',
      };
      return this.cachedProbe;
    }

    return new Promise<OsSandboxProbeResult>((resolve) => {
      execFile(
        SANDBOX_EXEC_BIN,
        ['-p', '(version 1)(allow default)', '/usr/bin/true'],
        { timeout: PROBE_TIMEOUT_MS },
        (error) => {
          if (!error) {
            this.cachedProbe = {
              available: true,
              kind: 'seatbelt',
              supportsNetworkIsolation: true,
            };
            resolve(this.cachedProbe);
            return;
          }
          const killed = Boolean((error as { killed?: boolean }).killed);
          const code = (error as { code?: number | string }).code;
          const result: OsSandboxProbeResult = {
            available: false,
            kind: 'seatbelt',
            supportsNetworkIsolation: true,
            reason: killed
              ? 'probe_timeout'
              : code === 71
                ? 'nested_sandbox_restricted'
                : `probe_failed_${String(code ?? 'unknown')}`,
          };
          // 超时不毒化缓存，允许下次重试探测。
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
    fs.mkdirSync(input.policy.sessionTempDir, { recursive: true, mode: 0o700 });
    const profile = compileSeatbeltProfile(input.policy);
    return {
      executable: SANDBOX_EXEC_BIN,
      args: ['-p', profile, input.executable, ...input.args],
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
    return classifySeatbeltDenial(exitCode, stderrTail);
  }
}
