import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { toHex } from '../bytes.js';
import { KEY_LENGTH, ProtocolError, hash } from './primitives.js';

/**
 * 密钥推导与摘要的家庭入口：桌面主进程需要「同一把密钥既能做 Noise 静态密钥又能对外公布公钥」，
 * 但协议层不允许调用方自己拼曲线实现——两端必须共用同一份曲线与摘要版本。
 */

/** X25519 公钥推导；私钥长度不符时抛 NOISE_INVALID_KEY。 */
export function x25519PublicKey(secretKey: Uint8Array): Uint8Array {
  if (secretKey.length !== KEY_LENGTH) throw new ProtocolError('NOISE_INVALID_KEY');
  return x25519.getPublicKey(secretKey);
}

/** Ed25519 公钥推导；私钥是 32 字节种子。 */
export function ed25519PublicKey(secretKey: Uint8Array): Uint8Array {
  if (secretKey.length !== KEY_LENGTH) throw new ProtocolError('NOISE_INVALID_KEY');
  return ed25519.getPublicKey(secretKey);
}

/** 公钥的 SHA-256 小写十六进制；设备指纹与授权索引都用它。 */
export function sha256Hex(bytes: Uint8Array): string {
  return toHex(hash(bytes));
}
