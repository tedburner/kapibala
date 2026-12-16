import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isHardenedDacl,
  parseSddlDacl,
  parseWhoamiUserSid,
  protectWindowsIdentity,
} from '../src/main/remote/windows-acl.js';

const USER_SID = 'S-1-5-21-2118450860-4101222016-1364919387-1001';
const ALLOWED = new Set([USER_SID, 'S-1-5-18', 'S-1-5-32-544']);

describe('windows-acl SDDL 解析与校验', () => {
  it('识别已切断继承且仅允许授权主体的目录与文件 SDDL', () => {
    const dirDacl = parseSddlDacl(
      `\uFEFFremote\r\nD:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FA;;;${USER_SID})\r\n`,
    );
    expect(isHardenedDacl(dirDacl, true, ALLOWED)).toBe(true);
    expect(isHardenedDacl(dirDacl, false, ALLOWED)).toBe(false);

    const fileDacl = parseSddlDacl(
      `identity.json\r\nD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${USER_SID})S:AI\r\n`,
    );
    expect(isHardenedDacl(fileDacl, false, ALLOWED)).toBe(true);
    expect(isHardenedDacl(fileDacl, true, ALLOWED)).toBe(false);
  });

  it('拒绝未受保护、含继承项或包含非授权主体的 DACL', () => {
    const unprotected = parseSddlDacl(
      `remote\r\nD:AI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FA;;;${USER_SID})\r\n`,
    );
    expect(isHardenedDacl(unprotected, true, ALLOWED)).toBe(false);

    const inherited = parseSddlDacl(
      `identity.json\r\nD:P(A;ID;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;${USER_SID})\r\n`,
    );
    expect(isHardenedDacl(inherited, false, ALLOWED)).toBe(false);

    const extraPrincipal = parseSddlDacl(
      `identity.json\r\nD:P(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;${USER_SID})(A;;FR;;;WD)\r\n`,
    );
    expect(isHardenedDacl(extraPrincipal, false, ALLOWED)).toBe(false);
  });

  it('将内置管理员（RID -500）的 SDDL 简写 LA 还原为当前用户 SID', () => {
    const adminSid = 'S-1-5-21-2118450860-4101222016-1364919387-500';
    const adminAllowed = new Set([adminSid, 'S-1-5-18', 'S-1-5-32-544']);
    const sddl = 'remote\r\nO:BAG:SYD:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FA;;;LA)S:AI\r\n';
    expect(isHardenedDacl(parseSddlDacl(sddl, adminSid), true, adminAllowed)).toBe(true);
    // 非 -500 账号不得把 LA 误认为当前用户。
    expect(isHardenedDacl(parseSddlDacl(sddl, USER_SID), true, ALLOWED)).toBe(false);
  });

  it('从 whoami CSV 输出提取标准 SID，不受用户名编码影响', () => {
    expect(parseWhoamiUserSid(`"host\\用户","${USER_SID}"\r\n`)).toBe(USER_SID);
    expect(parseWhoamiUserSid('invalid')).toBeUndefined();
  });
});

describe.runIf(process.platform === 'win32')('protectWindowsIdentity 实机加固', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('剥离额外的显式 Everyone 授权并保持幂等', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kpbl-win-acl-'));
    dirs.push(dir);
    const file = join(dir, 'identity.json');
    writeFileSync(file, '{}');
    const icacls = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
    const grantEveryone = spawnSync(icacls, [file, '/grant', '*S-1-1-0:R'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    expect(grantEveryone.status).toBe(0);

    protectWindowsIdentity(dir);
    protectWindowsIdentity(file);
    // 再次调用应命中进程缓存且幂等成功。
    protectWindowsIdentity(file);
  });
});
