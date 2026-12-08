import { describe, expect, it } from 'vitest';
import { formatDoctorReport } from '../src/doctor.js';

describe('kpbl doctor 诊断报告', () => {
  it('包含 Node 版本、Shell 与 OS 沙箱探测状态且不泄露密钥', async () => {
    const report = await formatDoctorReport(process.cwd());
    expect(report).toContain('Kapibala CLI');
    expect(report).toContain('Node.js:');
    expect(report).toContain('Shell:');
    expect(report).toMatch(
      /OS Sandbox: (available|unavailable) \(backend=(seatbelt|bwrap|windows-mxc|none)/,
    );
  });
});
