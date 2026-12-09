import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';

const KEY_FILE_NAME = '.safe-storage-key.bin';

/**
 * 为 Agent Host 的 MCP OAuth 凭据加解密准备主密钥。
 *
 * 首次运行生成 32 字节随机密钥并用 Electron `safeStorage` 加密落盘，后续直接解密返回；
 * `safeStorage` 不可用（如无钥匙串的 Linux）时返回 `undefined`，由 Host 回退到 `0600`
 * 明文信封，绝不因加密不可用阻断宿主启动。任何读写异常同样降级而非抛错。
 */
export function loadOrCreateMcpOAuthMasterKey(homeDirectory: string): string | undefined {
  if (!safeStorage.isEncryptionAvailable()) return undefined;
  const dir = path.join(homeDirectory, '.kapibala', 'mcp-oauth');
  const file = path.join(dir, KEY_FILE_NAME);
  try {
    if (fs.existsSync(file)) {
      return safeStorage.decryptString(fs.readFileSync(file));
    }
    const key = randomBytes(32).toString('base64');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, safeStorage.encryptString(key), { mode: 0o600 });
    return key;
  } catch {
    return undefined;
  }
}
