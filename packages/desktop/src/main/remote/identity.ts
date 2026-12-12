import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { ed25519PublicKey, sha256Hex, x25519PublicKey } from '@kiturone/kapibala-protocol/noise';
import { protectWindowsIdentity } from './windows-acl.js';

/** 本机远程身份：Noise 静态密钥（主机身份）与设备密钥（访问端身份）。 */
export interface RemoteIdentity {
  /** X25519 静态私钥；主机用它完成 NK 握手。 */
  readonly staticKey: Uint8Array;
  /** 主机静态公钥；邀请与配对记录里对外公布的就是它。 */
  readonly staticPublicKey: Uint8Array;
  /** Ed25519 设备私钥；访问端向主机提交设备证明时使用。 */
  readonly deviceSecretKey: Uint8Array;
  /** 设备公钥指纹（SHA-256 小写十六进制）；主机按它识别设备。 */
  readonly deviceKey: string;
}

interface StoredIdentity {
  readonly version: 1;
  readonly staticKey: string;
  readonly deviceSecretKey: string;
}

const IDENTITY_FILE = 'identity.json';

/**
 * 读取或初始化本机远程身份。
 * 前置约束：密钥文件必须位于仅当前用户可读写的目录；权限不符或读写失败一律抛 REMOTE_STORAGE_UNAVAILABLE，
 *   调用方据此关闭远程功能，而不是在宽松权限的路径上继续使用同一把密钥。
 * 失败边界：文件损坏或字段长度不合法时不尝试「修复」，直接拒绝启用远程访问。
 * 设计取舍：身份文件独立于全局设置，避免被配置导入导出、日志或诊断包顺带复制；
 *   POSIX 走 `0700`/`0600` 位检查，Windows 在写入前收紧目录 DACL，使用前复核独立文件。
 */
export function loadRemoteIdentity(homeDirectory: string): RemoteIdentity {
  try {
    return openIdentity(homeDirectory);
  } catch {
    // 文件系统错误可能携带本机绝对路径，禁止原样传给诊断日志或访问端。
    throw new Error('REMOTE_STORAGE_UNAVAILABLE');
  }
}

/** 两把密钥来自同一份文件，须在权限复核和长度检查全部完成后才向调用方返回。 */
function openIdentity(homeDirectory: string): RemoteIdentity {
  const directory = join(homeDirectory, '.kapibala', 'remote');
  ensurePrivateDirectory(directory);
  const file = join(directory, IDENTITY_FILE);
  const stored = readOrCreate(file);
  const staticKey = Buffer.from(stored.staticKey, 'base64url');
  const deviceSecretKey = Buffer.from(stored.deviceSecretKey, 'base64url');
  if (staticKey.length !== 32 || deviceSecretKey.length !== 32)
    throw new Error('REMOTE_STORAGE_UNAVAILABLE');
  return {
    staticKey: new Uint8Array(staticKey),
    staticPublicKey: x25519PublicKey(new Uint8Array(staticKey)),
    deviceSecretKey: new Uint8Array(deviceSecretKey),
    deviceKey: sha256Hex(ed25519PublicKey(new Uint8Array(deviceSecretKey))),
  };
}

function readOrCreate(file: string): StoredIdentity {
  if (existsSync(file)) {
    verifyPrivateFile(file);
    try {
      const stored = JSON.parse(readFileSync(file, 'utf8')) as StoredIdentity;
      if (
        stored.version === 1 &&
        typeof stored.staticKey === 'string' &&
        typeof stored.deviceSecretKey === 'string'
      )
        return stored;
    } catch {
      /* 落到下方的统一错误码。 */
    }
    throw new Error('REMOTE_STORAGE_UNAVAILABLE');
  }
  const stored: StoredIdentity = {
    version: 1,
    staticKey: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'),
    deviceSecretKey: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'),
  };
  writeFileSync(file, JSON.stringify(stored), { mode: 0o600, flag: 'wx' });
  verifyPrivateFile(file);
  return stored;
}

/** 目录权限：POSIX 必须恰好 `0700`；不满足时尝试收紧一次，仍不满足则拒绝。 */
function ensurePrivateDirectory(directory: string): void {
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
  if (process.platform === 'win32') {
    protectWindowsIdentity(directory);
    return;
  }
  if ((statSync(directory).mode & 0o777) === 0o700) return;
  try {
    chmodSync(directory, 0o700);
  } catch {
    throw new Error('REMOTE_STORAGE_UNAVAILABLE');
  }
  if ((statSync(directory).mode & 0o777) !== 0o700) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
}

/** 文件权限：POSIX 不允许组或其他用户有任何权限。 */
function verifyPrivateFile(file: string): void {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
  if (process.platform === 'win32') {
    protectWindowsIdentity(file);
    return;
  }
  const mode = statSync(file).mode & 0o777;
  if (mode === 0o600 || mode === 0o400) return;
  try {
    chmodSync(file, 0o600);
  } catch {
    throw new Error('REMOTE_STORAGE_UNAVAILABLE');
  }
  if ((statSync(file).mode & 0o777) !== 0o600) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
}
