import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat } from '../bytes.js';
import type { RandomSource } from '../random.js';

/** X25519 密钥长度，也是 ChaChaPoly 密钥与 SHA-256 输出长度。 */
export const KEY_LENGTH = 32;
/** ChaCha20-Poly1305 认证标签长度；每条密文比明文多出这一段。 */
export const TAG_LENGTH = 16;
/** AEAD 在握手阶段的 12 字节随机数：4 字节零前缀加 8 字节小端计数。 */
export const AEAD_NONCE_LENGTH = 12;

/** 协议层统一的失败类型：`code` 是稳定的大写常量，`message` 不含任何密钥或明文。 */
export class ProtocolError extends Error {
  constructor(
    readonly code: string,
    message = code,
  ) {
    super(message);
    this.name = 'ProtocolError';
  }
}

/** SHA-256( parts 依次拼接 )；入参不落盘、不拼接修改。 */
export function hash(...parts: readonly Uint8Array[]): Uint8Array {
  return sha256(concat(parts));
}

/** Noise 的 HKDF：temp = HMAC(ck, ikm)，随后按 1、2…逐段展开，各取一个哈希长度。 */
export function noiseHkdf(
  chainingKey: Uint8Array,
  inputKeyingMaterial: Uint8Array,
  count: number,
): Uint8Array {
  const tempKey = hmac(sha256, chainingKey, inputKeyingMaterial);
  const blocks: Uint8Array[] = [];
  let previous: Uint8Array = new Uint8Array(0);
  for (let index = 1; index <= count; index++) {
    previous = hmac(sha256, tempKey, concat([previous, Uint8Array.of(index)]));
    blocks.push(previous);
  }
  return concat(blocks);
}

/** X25519 密钥对；私钥来自注入的随机源，公钥由私钥推出。 */
export function generateKeyPair(random: RandomSource): {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
} {
  const secretKey = random.bytes(KEY_LENGTH);
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

/**
 * X25519 共享秘密。
 * 失败边界：对端给出低阶点时结果全零，noble 会抛错；这里统一转成 null，由调用方中止握手，
 *   不把可被对方选择的退化结果混入链式密钥。
 */
export function diffieHellman(secretKey: Uint8Array, publicKey: Uint8Array): Uint8Array | null {
  if (secretKey.length !== KEY_LENGTH || publicKey.length !== KEY_LENGTH) return null;
  try {
    return x25519.scalarMult(secretKey, publicKey);
  } catch {
    return null;
  }
}

function nonce(counter: bigint): Uint8Array {
  const out = new Uint8Array(AEAD_NONCE_LENGTH);
  new DataView(out.buffer).setBigUint64(4, counter, true);
  return out;
}

/** ChaCha20-Poly1305 加密；随机数由调用方按方向与序号管理，密文带 16 字节标签。 */
export function aeadEncrypt(
  key: Uint8Array,
  counter: bigint,
  plaintext: Uint8Array,
  associatedData?: Uint8Array,
): Uint8Array {
  return chacha20poly1305(key, nonce(counter), associatedData).encrypt(plaintext);
}

/** ChaCha20-Poly1305 解密；密文过短或认证失败返回 null，不抛出也不返回部分明文。 */
export function aeadDecrypt(
  key: Uint8Array,
  counter: bigint,
  ciphertext: Uint8Array,
  associatedData?: Uint8Array,
): Uint8Array | null {
  if (ciphertext.length < TAG_LENGTH) return null;
  try {
    return chacha20poly1305(key, nonce(counter), associatedData).decrypt(ciphertext);
  } catch {
    return null;
  }
}
