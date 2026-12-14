import { ed25519 } from '@noble/curves/ed25519.js';
import { concat, toHex, utf8 } from '../bytes.js';
import type { RandomSource } from '../random.js';
import type { NoiseRole } from './handshake.js';
import { KEY_LENGTH, ProtocolError, hash } from './primitives.js';

/** 设备证明的域分隔标签；改动它等于换一套证明格式，旧证明一律失效。 */
export const DEVICE_PROOF_LABEL = 'Kapibala-Remote-DeviceProof-v1';
/** Ed25519 私钥种子与公钥长度。 */
export const DEVICE_KEY_LENGTH = 32;
/** Ed25519 签名长度。 */
export const DEVICE_PROOF_LENGTH = 64;

/**
 * 构造被签名的消息：标签、零字节分隔、角色字节、握手哈希。
 * 设计取舍：把握手哈希纳入签名，证明就与「这一次握手」绑定——在另一条通道上重放旧证明必然失败；
 *   角色字节防止主机与访问端的证明互相顶替。
 */
export function deviceProofMessage(
  handshakeHash: Uint8Array,
  role: NoiseRole = 'initiator',
): Uint8Array {
  if (handshakeHash.length !== KEY_LENGTH) throw new ProtocolError('INVALID_HANDSHAKE_HASH');
  return concat([
    utf8(DEVICE_PROOF_LABEL),
    Uint8Array.of(0),
    Uint8Array.of(role === 'initiator' ? 1 : 2),
    handshakeHash,
  ]);
}

/** 生成一对独立的 Ed25519 设备密钥；私钥是 32 字节种子，由调用方妥善保管。 */
export function generateDeviceKey(random: RandomSource): {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
} {
  const secretKey = random.bytes(DEVICE_KEY_LENGTH);
  return { secretKey, publicKey: ed25519.getPublicKey(secretKey) };
}

/** 用设备私钥对握手哈希签名；私钥长度非法时抛 NOISE_INVALID_KEY。 */
export function signDeviceProof(
  deviceSecretKey: Uint8Array,
  handshakeHash: Uint8Array,
  role: NoiseRole = 'initiator',
): Uint8Array {
  if (deviceSecretKey.length !== DEVICE_KEY_LENGTH) throw new ProtocolError('NOISE_INVALID_KEY');
  return ed25519.sign(deviceProofMessage(handshakeHash, role), deviceSecretKey);
}

/**
 * 校验设备证明。
 * 失败边界：任何输入长度不符或签名不合法都返回 false，不抛出——失败原因是外部可控的，不能变成可探测的异常路径。
 */
export function verifyDeviceProof(
  devicePublicKey: Uint8Array,
  proof: Uint8Array,
  handshakeHash: Uint8Array,
  role: NoiseRole = 'initiator',
): boolean {
  if (
    devicePublicKey.length !== DEVICE_KEY_LENGTH ||
    proof.length !== DEVICE_PROOF_LENGTH ||
    handshakeHash.length !== KEY_LENGTH
  )
    return false;
  try {
    return ed25519.verify(proof, deviceProofMessage(handshakeHash, role), devicePublicKey);
  } catch {
    return false;
  }
}

/**
 * 供用户核对的设备指纹：公钥的 SHA-256 取前 16 字节，大写十六进制每 4 位一组。
 * 设计取舍：指纹只用于人眼比对与日志脱敏，不参与任何协议判定。
 */
export function deviceFingerprint(publicKey: Uint8Array): string {
  if (publicKey.length !== DEVICE_KEY_LENGTH) throw new ProtocolError('NOISE_INVALID_KEY');
  const digest = toHex(hash(publicKey)).slice(0, 32).toUpperCase();
  return digest.match(/.{1,4}/g)?.join(' ') ?? digest;
}
