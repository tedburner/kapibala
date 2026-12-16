import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 本进程内已确认加固的目标；Windows 路径大小写不敏感，按小写归一。 */
const verified = new Set<string>();
/** 当前登录用户 SID 进程内缓存，避免重复启动 whoami.exe。 */
let cachedUserSid: string | undefined;

const TOOL_TIMEOUT_MS = 5000;
const SYSTEM_SID = 'S-1-5-18';
const ADMINISTRATORS_SID = 'S-1-5-32-544';

/** 常见 SDDL 简写主体到标准 SID 的映射，用于识别并剥离非授权主体。 */
const SDDL_TRUSTEE_SIDS: Record<string, string> = {
  SY: SYSTEM_SID,
  BA: ADMINISTRATORS_SID,
  WD: 'S-1-1-0',
  BU: 'S-1-5-32-545',
  AU: 'S-1-5-11',
  IU: 'S-1-5-4',
  NU: 'S-1-5-2',
  BG: 'S-1-5-32-546',
  AN: 'S-1-5-7',
  LS: 'S-1-5-19',
  NS: 'S-1-5-20',
  CO: 'S-1-3-0',
  CG: 'S-1-3-1',
  OW: 'S-1-3-4',
};

interface ParsedAce {
  readonly type: string;
  readonly flags: string;
  readonly rights: string;
  readonly objectGuid: string;
  readonly inheritObjectGuid: string;
  readonly trustee: string;
  readonly sid: string | undefined;
}

interface ParsedDacl {
  readonly protected: boolean;
  readonly aces: readonly ParsedAce[];
}

function normalizeTrusteeSid(trustee: string, userSid?: string): string | undefined {
  if (/^S-\d+(?:-\d+)+$/.test(trustee)) return trustee;
  // Windows SDDL 会把本机内置管理员（RID -500）与来宾（RID -501）缩写为 LA / LG，
  // GitHub Actions 的 runneradmin 即属于 -500，需按当前用户 SID 还原。
  if (trustee === 'LA' && userSid?.endsWith('-500')) return userSid;
  if (trustee === 'LG' && userSid?.endsWith('-501')) return userSid;
  return SDDL_TRUSTEE_SIDS[trustee];
}

/**
 * 解析 `icacls /save` 导出的 SDDL 文本中的 DACL 段。
 * 前置约束：输入为单个目标的 SDDL 文件正文（含首行目标名与次行安全描述符）。
 * 失败边界：未找到合法 `D:` 段或存在格式异常的 ACE 元组时返回 `undefined`，调用方按未达标处理。
 */
export function parseSddlDacl(content: string, userSid?: string): ParsedDacl | undefined {
  const lines = content
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const descriptor = lines.slice(1).find((line) => line.includes('D:'));
  if (!descriptor) return undefined;
  const daclStart = descriptor.indexOf('D:');
  // 仅截取 D: 段，忽略可能位于其前的 O:/G: 段与跟随其后的 S:（SACL）段。
  const daclPart = descriptor.slice(daclStart + 2).split('S:')[0] ?? '';
  const firstParen = daclPart.indexOf('(');
  const headerFlags = firstParen === -1 ? daclPart : daclPart.slice(0, firstParen);
  if (!/^[A-Z]*$/.test(headerFlags)) return undefined;
  const acesPart = firstParen === -1 ? '' : daclPart.slice(firstParen);
  const aces: ParsedAce[] = [];
  if (acesPart.length > 0) {
    const pattern = /\(([^()]*)\)/g;
    let consumed = 0;
    for (const match of acesPart.matchAll(pattern)) {
      if (match.index !== consumed) return undefined;
      consumed += match[0].length;
      const fields = match[1].split(';');
      if (fields.length !== 6) return undefined;
      const [type, flags, rights, objectGuid, inheritObjectGuid, trustee] = fields;
      aces.push({
        type,
        flags,
        rights,
        objectGuid,
        inheritObjectGuid,
        trustee,
        sid: normalizeTrusteeSid(trustee, userSid),
      });
    }
    if (consumed !== acesPart.length) return undefined;
  }
  return {
    protected: headerFlags.includes('P'),
    aces,
  };
}

/**
 * 校验解析后的 DACL 是否已满足远程身份存储隔离要求。
 * 前置约束：`allowedSids` 为去重后的允许主体集合（当前用户 + SYSTEM + Administrators）。
 * 失败边界：任一 ACE 含继承标记、非 Allow、权限非 FullControl、继承位不匹配或出现集合外主体均判为未达标。
 */
export function isHardenedDacl(
  dacl: ParsedDacl | undefined,
  isDirectory: boolean,
  allowedSids: ReadonlySet<string>,
): boolean {
  if (!dacl || !dacl.protected || dacl.aces.length !== allowedSids.size) return false;
  const seen = new Set<string>();
  for (const ace of dacl.aces) {
    if (ace.type !== 'A') return false;
    if (ace.rights !== 'FA' && ace.rights.toLowerCase() !== '0x1f01ff') return false;
    if (ace.objectGuid !== '' || ace.inheritObjectGuid !== '') return false;
    if (ace.flags.includes('ID')) return false;
    if (isDirectory) {
      if (ace.flags !== 'OICI' && ace.flags !== 'CIOI') return false;
    } else if (ace.flags !== '') {
      return false;
    }
    if (!ace.sid || !allowedSids.has(ace.sid) || seen.has(ace.sid)) return false;
    seen.add(ace.sid);
  }
  return seen.size === allowedSids.size;
}

/** 从 `whoami /user /fo csv /nh` 输出提取当前用户的标准 SID，忽略本地化用户名编码差异。 */
export function parseWhoamiUserSid(output: string): string | undefined {
  const match = output.trim().match(/"(S-\d+(?:-\d+)+)"$/);
  return match?.[1];
}

function resolveCurrentUserSid(system32: string): string {
  if (cachedUserSid) return cachedUserSid;
  const result = spawnSync(join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    windowsHide: true,
    timeout: TOOL_TIMEOUT_MS,
    encoding: 'latin1',
  });
  if (result.status !== 0 || typeof result.stdout !== 'string') {
    throw new Error('REMOTE_STORAGE_UNAVAILABLE');
  }
  const sid = parseWhoamiUserSid(result.stdout);
  if (!sid) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
  cachedUserSid = sid;
  return sid;
}

function readTargetDacl(
  icaclsExe: string,
  target: string,
  userSid: string,
): ParsedDacl | undefined {
  const sddlFile = join(tmpdir(), `kpbl-acl-${process.pid}-${randomUUID()}.sddl`);
  try {
    const result = spawnSync(icaclsExe, [target, '/save', sddlFile], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: TOOL_TIMEOUT_MS,
    });
    if (result.status !== 0) return undefined;
    return parseSddlDacl(readFileSync(sddlFile, 'utf16le'), userSid);
  } catch {
    return undefined;
  } finally {
    try {
      unlinkSync(sddlFile);
    } catch {
      /* 临时 SDDL 文件可能未创建或已被清理。 */
    }
  }
}

/**
 * 仅在 Windows 按需初始化身份时执行。
 * 前置约束：目标必须是已存在的普通目录或文件（拒绝符号链接与目录联接）；
 *   加固结果按路径缓存在进程内，同一目标只校验/收紧一次。
 * 失败边界：系统工具缺失、报错、超时或写入后 SDDL 复核不一致一律抛 REMOTE_STORAGE_UNAVAILABLE，
 *   调用方据此关闭远程功能。
 * 设计取舍：改用原生 Win32 工具 `whoami.exe` + `icacls.exe`（基于 `*SID` 与 SDDL `/save` 复核），
 *   不启动 `powershell.exe` / .NET CLR——Windows CI 无控制台会话下 Electron 主进程拉起 PowerShell
 *   会持续阻塞直至超时，而原生 Win32 控制台工具在毫秒级内稳定返回，且 `/inheritance:r /grant:r`
 *   仅提交 DACL 不触碰 SACL，非提权进程重复执行保持幂等。
 */
export function protectWindowsIdentity(target: string): void {
  const key = target.toLowerCase();
  if (verified.has(key)) return;
  const root = process.env.SystemRoot;
  if (!root) throw new Error('REMOTE_STORAGE_UNAVAILABLE');

  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(target);
  } catch {
    throw new Error('REMOTE_STORAGE_UNAVAILABLE');
  }
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
    throw new Error('REMOTE_STORAGE_UNAVAILABLE');
  }
  const isDirectory = stat.isDirectory();

  const system32 = join(root, 'System32');
  const userSid = resolveCurrentUserSid(system32);
  const allowedSids = new Set([userSid, SYSTEM_SID, ADMINISTRATORS_SID]);
  const icaclsExe = join(system32, 'icacls.exe');

  const current = readTargetDacl(icaclsExe, target, userSid);
  if (!isHardenedDacl(current, isDirectory, allowedSids)) {
    const args: string[] = [target, '/inheritance:r'];
    if (current) {
      const extraSids = new Set<string>();
      for (const ace of current.aces) {
        if (!ace.flags.includes('ID') && ace.sid && !allowedSids.has(ace.sid)) {
          extraSids.add(ace.sid);
        }
      }
      for (const sid of extraSids) {
        args.push('/remove', `*${sid}`);
      }
    }
    const grantFlags = isDirectory ? '(OI)(CI)F' : 'F';
    for (const sid of allowedSids) {
      args.push('/grant:r', `*${sid}:${grantFlags}`);
    }
    const applied = spawnSync(icaclsExe, args, {
      windowsHide: true,
      stdio: 'ignore',
      timeout: TOOL_TIMEOUT_MS,
    });
    if (applied.status !== 0) {
      throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    }
    const after = readTargetDacl(icaclsExe, target, userSid);
    if (!isHardenedDacl(after, isDirectory, allowedSids)) {
      throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    }
  }

  verified.add(key);
}
