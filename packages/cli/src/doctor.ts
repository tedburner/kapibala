import { detectShell, probeOsSandbox } from '@kiturone/kapibala';
import { CLI_VERSION } from './version.js';

/**
 * 采集并格式化 `kpbl doctor` 环境与安全隔离诊断报告。
 *
 * 约束：
 * - 诚实输出当前平台 OS 内核沙箱探测结果（`seatbelt` / `bwrap` / `windows-mxc` / `none`）与降级原因；
 * - 绝不伪造可用态，绝不输出任何 API Key 或敏感凭据。
 */
export async function formatDoctorReport(cwd = process.cwd()): Promise<string> {
  const sandbox = await probeOsSandbox();
  let shellSummary = 'unavailable';
  try {
    const detected = detectShell({ preference: 'auto', cwd });
    shellSummary = `${detected.kind} (${detected.executable})`;
  } catch (err) {
    shellSummary = err instanceof Error ? err.message : 'unavailable';
  }

  const lines = [
    `Kapibala CLI v${CLI_VERSION} — Environment Doctor`,
    `Node.js: ${process.version} (${process.platform}/${process.arch})`,
    `Shell: ${shellSummary}`,
    `OS Sandbox: ${sandbox.available ? 'available' : 'unavailable'} (backend=${sandbox.kind}, networkIsolation=${sandbox.supportsNetworkIsolation})`,
  ];
  if (sandbox.reason) {
    lines.push(`OS Sandbox Note: ${sandbox.reason}`);
  }
  return lines.join('\n');
}

/** 执行 `kpbl doctor` 并输出诊断摘要到标准输出。 */
export async function runDoctorCommand(cwd = process.cwd()): Promise<void> {
  console.log(await formatDoctorReport(cwd));
}
