import { execFileSync } from 'node:child_process';
import { linkSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { loadRemoteIdentity } from '../src/main/remote/identity.js';

const homes: string[] = [];
function setup() {
  const home = mkdtempSync(join(tmpdir(), 'kpbl-identity-'));
  homes.push(home);
  const identity = loadRemoteIdentity(home);
  const directory = join(home, '.kapibala', 'remote');
  return { home, directory, file: join(directory, 'identity.json'), identity };
}
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

it('私钥有多个硬链接时拒绝继续使用', () => {
  const { home, file } = setup();
  linkSync(file, join(home, 'copy'));
  expect(() => loadRemoteIdentity(home)).toThrow('REMOTE_STORAGE_UNAVAILABLE');
}, 20000);

it.skipIf(process.platform === 'win32')('私钥与目录按本人权限创建，重读保持设备身份', () => {
  const { home, file, directory, identity } = setup();
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(directory).mode & 0o777).toBe(0o700);
  expect(loadRemoteIdentity(home).deviceKey).toBe(identity.deviceKey);
});

it.runIf(process.platform === 'win32')(
  'Windows 目录和文件均切断继承且仅允许本机用户和管理主体',
  () => {
    const { directory, file } = setup();
    for (const target of [directory, file]) {
      const report = JSON.parse(
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `
      $acl=Get-Acl -LiteralPath $env:KPBL_TEST_TARGET
      $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
      @{ protected=$acl.AreAccessRulesProtected; user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ids=@($rules | ForEach-Object { $_.IdentityReference.Value }) } | ConvertTo-Json -Compress
    `,
          ],
          { env: { ...process.env, KPBL_TEST_TARGET: target }, encoding: 'utf8' },
        ),
      ) as { protected: boolean; user: string; ids: string[] };
      expect(report.protected).toBe(true);
      expect(new Set(report.ids)).toEqual(new Set([report.user, 'S-1-5-18', 'S-1-5-32-544']));
    }
  },
  20000,
);
