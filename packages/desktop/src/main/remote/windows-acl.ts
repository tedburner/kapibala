import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 使用固定的系统脚本和 SID，避免本地化账户名、路径转义和 PowerShell 配置文件影响权限判定。
// 目录先收紧再创建密钥，已有文件单独切断继承；仅处理本机用户或系统管理主体持有的对象。
// 幂等：先只读复核，已达标直接返回；确需写入时只提交 DACL 段，绝不触碰 SACL——
// 非提权进程没有 SeSecurityPrivilege，Set-Acl 会连同 SACL 一起提交，对已保护的对象必然失败。
const protect = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:KPBL_ACL_TARGET
$container = [System.IO.Directory]::Exists($path)
if (!$container -and ![System.IO.File]::Exists($path)) { throw 'missing' }
$info = if ($container) { New-Object System.IO.DirectoryInfo $path } else { New-Object System.IO.FileInfo $path }
if ($info.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sids = @()
foreach ($candidate in @($user.Value, 'S-1-5-18', 'S-1-5-32-544')) {
  if ($sids -notcontains $candidate) { $sids += $candidate }
}
$type = [Security.Principal.SecurityIdentifier]
$sections = [Security.AccessControl.AccessControlSections]
if ($info.GetAccessControl($sections::Owner).GetOwner($type).Value -notin $sids) { throw 'owner' }
$flags = if ($container) { 'ContainerInherit, ObjectInherit' } else { 'None' }

function Test-Hardened {
  param($acl, [bool] $container)
  if (!$acl.AreAccessRulesProtected) { return $false }
  $rules = @($acl.GetAccessRules($true, $true, $type))
  if ($rules.Count -ne $sids.Count) { return $false }
  $expected = if ($container) { 'ContainerInherit, ObjectInherit' } else { 'None' }
  foreach ($rule in $rules) {
    if ($rule.IsInherited) { return $false }
    if ($rule.AccessControlType -ne 'Allow') { return $false }
    if ($rule.IdentityReference.Value -notin $sids) { return $false }
    if ($rule.FileSystemRights -ne 'FullControl') { return $false }
    if ($rule.InheritanceFlags.ToString() -ne $expected) { return $false }
    if ($rule.PropagationFlags -ne 'None') { return $false }
  }
  foreach ($sid in $sids) {
    $matched = 0
    foreach ($rule in $rules) { if ($rule.IdentityReference.Value -eq $sid) { $matched++ } }
    if ($matched -ne 1) { return $false }
  }
  return $true
}

$acl = $info.GetAccessControl($sections::Access)
if (!(Test-Hardened $acl $container)) {
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($ace in @($acl.GetAccessRules($true, $false, $type))) { $acl.RemoveAccessRuleSpecific($ace) }
  foreach ($sid in $sids) {
    $account = [Security.Principal.SecurityIdentifier]::new($sid)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($account, 'FullControl', $flags, 'None', 'Allow'))
  }
  $info.SetAccessControl($acl)
  if (!(Test-Hardened ($info.GetAccessControl($sections::Access)) $container)) { throw 'access' }
}
[Console]::Write('OK')
`;

/** 本进程内已确认加固的目标；Windows 路径大小写不敏感，按小写归一。 */
const verified = new Set<string>();
let debugPinged = false;

/**
 * 仅在 Windows 按需初始化身份时执行。
 * 前置约束：目标必须是已存在的普通目录或文件，且所有者属于本机用户 / SYSTEM / Administrators；
 *   加固结果按路径缓存在进程内，同一目标只启动一次 PowerShell。
 * 失败边界：脚本报错、超时或写入后复核不一致一律抛 REMOTE_STORAGE_UNAVAILABLE，调用方据此关闭远程功能。
 * 设计取舍：复核与写入分成两步——已达标时不再写 ACL。已受保护的 DACL 再写一次会连同 SACL 一起提交，
 *   非提权进程缺少 SeSecurityPrivilege 必然失败，于是「第二次启动就再也读不到密钥」；
 *   而写 SACL 本身对隔离目标没有收益，收紧 DACL 已足够。
 */
export function protectWindowsIdentity(target: string): void {
  const key = target.toLowerCase();
  if (verified.has(key)) return;
  const root = process.env.SystemRoot;
  if (!root) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
  const exe = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env = { ...process.env, KPBL_ACL_TARGET: target };
  const writeDebug = (record: Record<string, unknown>) => {
    try {
      appendFileSync(join(tmpdir(), 'kpbl-acl-debug.log'), `${JSON.stringify(record)}\n`);
    } catch {
      /* 临时诊断日志失败不影响主流程。 */
    }
  };
  if (process.versions.electron && !debugPinged) {
    debugPinged = true;
    writeDebug({
      ping: 'env',
      envKeys: Object.keys(process.env).sort().join(','),
      TEMP: process.env.TEMP,
      ComSpec: process.env.ComSpec,
    });
    const variants: Array<[string, Record<string, unknown>]> = [
      ['default', {}],
      ['stdin-ignore', { stdio: ['ignore', 'pipe', 'pipe'] }],
      ['visible', { windowsHide: false }],
    ];
    for (const [label, extra] of variants) {
      const t0 = Date.now();
      const ping = spawnSync(
        exe,
        ['-NoProfile', '-NonInteractive', '-Command', "Write-Output 'PING'"],
        {
          env,
          windowsHide: true,
          timeout: 2000,
          encoding: 'utf8',
          ...extra,
        },
      );
      writeDebug({
        ping: label,
        elapsed: Date.now() - t0,
        status: ping.status,
        signal: ping.signal,
        error: ping.error?.message,
        stdout: ping.stdout?.slice(0, 80),
        stderr: ping.stderr?.slice(0, 120),
      });
    }
  }
  const started = Date.now();
  const result = spawnSync(
    exe,
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(protect, 'utf16le').toString('base64'),
    ],
    {
      env,
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
    },
  );
  writeDebug({
    target,
    elapsed: Date.now() - started,
    status: result.status,
    signal: result.signal,
    error: result.error?.message,
    stdout: result.stdout?.slice(0, 80),
    stderr: result.stderr?.slice(0, 200),
  });
  if (result.status !== 0 || result.stdout !== 'OK')
    throw new Error(
      `REMOTE_STORAGE_UNAVAILABLE:${result.error?.message ?? 'exit'}:${String(result.status)}:${(result.stderr ?? '').trim().slice(0, 120)}`,
    );
  verified.add(key);
}
