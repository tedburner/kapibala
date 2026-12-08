import { DarwinSeatbeltBackend } from './sandbox-darwin.js';
import { LinuxBwrapBackend } from './sandbox-linux.js';
import type {
  OsSandboxBackend,
  OsSandboxPolicy,
  OsSandboxProbeResult,
  SandboxDenialReason,
  WrappedSandboxSpawn,
} from './sandbox-policy.js';

/**
 * 不可用平台的诚实占位后端（如未通过 MXC PoC 的 Windows 环境）。
 * 始终返回 `available: false`，绝不静默放行或虚报已隔离。
 */
class UnavailableSandboxBackend implements OsSandboxBackend {
  readonly kind = 'none' as const;
  readonly supportsNetworkIsolation = false;

  constructor(private readonly reason: string) {}

  async probe(): Promise<OsSandboxProbeResult> {
    return {
      available: false,
      kind: 'none',
      supportsNetworkIsolation: false,
      reason: this.reason,
    };
  }

  async wrapSpawn(_input: {
    executable: string;
    args: readonly string[];
    cwd: string;
    env: Record<string, string | undefined>;
    policy: OsSandboxPolicy;
  }): Promise<WrappedSandboxSpawn> {
    throw new Error(`SANDBOX_UNAVAILABLE: ${this.reason}`);
  }

  classifyDenial(): { denied: boolean; reason: SandboxDenialReason } {
    return { denied: false, reason: 'unknown' };
  }
}

let defaultBackend: OsSandboxBackend | undefined;
let cachedProbeResult: OsSandboxProbeResult | undefined;

/** 获取当前运行平台对应的默认 OS 内核沙箱后端（进程内复用以保留探针缓存）。 */
export function getPlatformSandboxBackend(platform = process.platform): OsSandboxBackend {
  if (platform === process.platform && defaultBackend) return defaultBackend;
  const backend =
    platform === 'darwin'
      ? new DarwinSeatbeltBackend()
      : platform === 'linux'
        ? new LinuxBwrapBackend()
        : new UnavailableSandboxBackend(
            platform === 'win32' ? 'windows_sandbox_unsupported' : `unsupported_${platform}`,
          );
  if (platform === process.platform) defaultBackend = backend;
  return backend;
}

/** 同步读取进程内已缓存的 OS 沙箱探针结果；未预热时后台触发探测并返回 `undefined`（保守按未激活裁决）。 */
export function getCachedOsSandboxProbe(): OsSandboxProbeResult | undefined {
  if (cachedProbeResult) return cachedProbeResult;
  void probeOsSandbox().catch(() => {});
  return undefined;
}

/** 执行一次当前平台 OS 沙箱能力探测（结果进程内缓存）。 */
export async function probeOsSandbox(): Promise<OsSandboxProbeResult> {
  const result = await getPlatformSandboxBackend().probe();
  if (result.reason !== 'probe_timeout') {
    cachedProbeResult = result;
  }
  return result;
}
