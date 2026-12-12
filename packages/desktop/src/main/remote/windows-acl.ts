import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

// 使用固定的系统脚本和 SID，避免本地化账户名、路径转义和 PowerShell 配置文件影响权限判定。
// 目录先收紧再创建密钥，已有文件单独切断继承；仅处理本机用户或系统管理主体持有的对象。
const protect = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:KPBL_ACL_TARGET
$item = Get-Item -LiteralPath $path -Force
if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sids = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
$type = [Security.Principal.SecurityIdentifier]
$acl = Get-Acl -LiteralPath $path
if ($acl.GetOwner($type).Value -notin $sids) { throw 'owner' }
$acl.SetAccessRuleProtection($true, $false)
foreach ($ace in $acl.GetAccessRules($true, $false, $type)) {
  $acl.RemoveAccessRuleSpecific($ace)
}
$flags = if ($item.PSIsContainer) { 'ContainerInherit, ObjectInherit' } else { 'None' }
foreach ($sid in $sids) {
  $account = [Security.Principal.SecurityIdentifier]::new($sid)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($account, 'FullControl', $flags, 'None', 'Allow'))
}
Set-Acl -LiteralPath $path -AclObject $acl
$check = Get-Acl -LiteralPath $path
if (!$check.AreAccessRulesProtected -or $check.GetOwner($type).Value -notin $sids) { throw 'inheritance' }
$rules = $check.GetAccessRules($true, $true, $type)
foreach ($rule in $rules) {
  if ($rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -notin $sids) { throw 'access' }
}
if ($user.Value -notin @($rules | ForEach-Object { $_.IdentityReference.Value })) { throw 'user' }
[Console]::Write('OK')
`;

/** 仅在 Windows 按需初始化身份时执行。路径作为数据传递，失败、超时或无法复核时统一拒绝读取密钥。 */
export function protectWindowsIdentity(target: string): void {
  const root = process.env.SystemRoot;
  if (!root) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
  const result = spawnSync(
    join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(protect, 'utf16le').toString('base64'),
    ],
    {
      env: { ...process.env, KPBL_ACL_TARGET: target },
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
    },
  );
  if (result.status !== 0 || result.stdout !== 'OK') throw new Error('REMOTE_STORAGE_UNAVAILABLE');
}
