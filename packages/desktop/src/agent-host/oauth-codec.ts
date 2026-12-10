import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { SafeStorageCodec } from '@kiturone/kapibala-host/internal';

/**
 * 在 Agent Host 子进程内用主进程经 `safeStorage` 保护的主密钥实现 AES-256-GCM 编解码。
 *
 * 前置约束：`masterKeyBase64` 必须解码为 32 字节；密钥只经受控环境变量一次性传入，
 * 不落盘、不写日志。失败边界：密钥长度非法或密文被篡改时抛出，由凭据存储上层处理。
 * 设计取舍：`safeStorage` 仅主进程可用且凭据读写需同步完成，因此只把「主密钥的保管」
 * 交给 safeStorage，把「信封加解密」留在 Host 进程内，避免逐次凭据读写跨进程 IPC。
 */
export function createAesGcmSafeStorageCodec(masterKeyBase64: string): SafeStorageCodec {
  const key = Buffer.from(masterKeyBase64, 'base64');
  if (key.length !== 32) {
    throw new Error('OAUTH_CODEC_KEY_INVALID: expected 32-byte master key');
  }
  return {
    encrypt(plaintext: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
    },
    decrypt(ciphertextBase64: string): string {
      const raw = Buffer.from(ciphertextBase64, 'base64');
      if (raw.length < 28) throw new Error('OAUTH_CODEC_CIPHERTEXT_INVALID');
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}
