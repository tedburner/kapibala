import { x25519 } from '@noble/curves/ed25519.js';
import { concat } from '../bytes.js';
import type { RandomSource } from '../random.js';
import {
  KEY_LENGTH,
  ProtocolError,
  TAG_LENGTH,
  aeadDecrypt,
  aeadEncrypt,
  diffieHellman,
  hash,
  noiseHkdf,
} from './primitives.js';
import { TransportCipher, type TransportPair } from './transport.js';

/** 固定套件；握手与向量测试都以它为唯一合法协议名。 */
export const NOISE_PROTOCOL_NAME = 'Noise_NK_25519_ChaChaPoly_SHA256';

export type NoiseRole = 'initiator' | 'responder';

/** 发起方或响应方的握手输入；密钥缺省取自随机源，显式传入仅供向量测试与离线演算。 */
export interface NkHandshakeOptions {
  readonly role: NoiseRole;
  /** 响应方（主机）的静态私钥，即固定的主机身份。 */
  readonly staticKey?: Uint8Array;
  /** 发起方（访问端）持有的主机静态公钥，来自邀请或配对记录。 */
  readonly remoteStatic?: Uint8Array;
  /** 本方的握手临时私钥；缺省取自随机源。 */
  readonly ephemeralKey?: Uint8Array;
  /** 握手前言；双方必须一致，用于把本协议与其它 NK 用途分开。 */
  readonly prologue?: Uint8Array;
  readonly random?: RandomSource;
}

/** 握手完成后的拆分结果。 */
export interface NkComplete extends TransportPair {
  /** 双方一致的握手哈希；设备证明与审计以它标识这一次握手。 */
  readonly handshakeHash: Uint8Array;
  /** 被认证的主机静态公钥：发起方验证的是自己事先持有的那把，响应方得到的是自己的公钥。 */
  readonly hostStaticKey: Uint8Array;
}

/**
 * Noise NK 握手状态机，按规范 §7 的两条消息推进：`<- s`、`-> e, es`、`<- e, ee`。
 * 前置约束：同一个实例只完成一次握手；方法必须按角色顺序调用，乱序抛 NOISE_HANDSHAKE_STATE。
 * 失败边界：任何解密失败或对端公钥非法都会让实例进入失败态，之后的调用一律 NOISE_HANDSHAKE_FAILED；
 *   调用方必须丢弃连接，不允许在失败后换密钥重试。
 * 设计取舍：NK 只认证主机，访问端在 Noise 层是匿名的——访问端身份由握手后的 Ed25519 设备证明承担，
 *   而不是改用双向认证的 KK 或 IK：那样需要预置访问端 Noise 静态密钥，会让设备密钥承担两种用途。
 */
export class NkHandshake {
  readonly role: NoiseRole;
  private chainingKey: Uint8Array;
  private handshakeHash: Uint8Array;
  private cipherKey: Uint8Array | undefined;
  private nonce = 0n;
  private step = 0;
  private failed = false;
  private readonly hostStaticKey: Uint8Array;
  private readonly localStatic: Uint8Array | undefined;
  private localEphemeral: Uint8Array | undefined;
  private remoteEphemeral: Uint8Array | undefined;
  private readonly random: RandomSource | undefined;
  private readonly ephemeralKey: Uint8Array | undefined;

  constructor(options: NkHandshakeOptions) {
    this.role = options.role;
    if (options.role === 'initiator') {
      if (!options.remoteStatic || options.remoteStatic.length !== KEY_LENGTH)
        throw new ProtocolError('NOISE_MISSING_HOST_KEY');
      this.hostStaticKey = options.remoteStatic;
      this.localStatic = undefined;
    } else {
      if (!options.staticKey || options.staticKey.length !== KEY_LENGTH)
        throw new ProtocolError('NOISE_MISSING_STATIC_KEY');
      this.localStatic = options.staticKey;
      this.hostStaticKey = x25519.getPublicKey(options.staticKey);
    }
    this.random = options.random;
    this.ephemeralKey = options.ephemeralKey;
    // 协议名不超过一个哈希长度时直接零填充作为初始哈希，不先做哈希（规范 InitializeSymmetric）。
    const name = new TextEncoder().encode(NOISE_PROTOCOL_NAME);
    this.handshakeHash =
      name.length >= KEY_LENGTH ? name : concat([name, new Uint8Array(KEY_LENGTH - name.length)]);
    this.chainingKey = this.handshakeHash;
    // 前言与预消息里的主机静态公钥依次进入握手哈希。
    this.mixHash(options.prologue ?? new Uint8Array(0));
    this.mixHash(this.hostStaticKey);
  }

  /** 发起方写出 `-> e, es`。 */
  writeFirstMessage(payload: Uint8Array): Uint8Array {
    this.expect('initiator', 0);
    try {
      this.localEphemeral = this.nextKey();
      const publicKey = x25519.getPublicKey(this.localEphemeral);
      this.mixHash(publicKey);
      this.mixKey(diffieHellman(this.localEphemeral, this.hostStaticKey));
      const message = concat([publicKey, this.encryptAndHash(payload)]);
      this.step = 1;
      return message;
    } catch (error) {
      return this.fail(error);
    }
  }

  /** 响应方读入 `-> e, es`，返回其中的载荷。 */
  readFirstMessage(message: Uint8Array): Uint8Array {
    this.expect('responder', 0);
    try {
      if (message.length < KEY_LENGTH + TAG_LENGTH)
        throw new ProtocolError('NOISE_HANDSHAKE_FAILED');
      this.remoteEphemeral = message.slice(0, KEY_LENGTH);
      this.mixHash(this.remoteEphemeral);
      this.mixKey(diffieHellman(this.localStatic!, this.remoteEphemeral));
      const payload = this.decryptAndHash(message.subarray(KEY_LENGTH));
      this.step = 1;
      return payload;
    } catch (error) {
      return this.fail(error);
    }
  }

  /** 响应方写出 `<- e, ee`，同时得到线上消息与完成后的两个方向。 */
  writeSecondMessage(payload: Uint8Array): { message: Uint8Array; complete: NkComplete } {
    this.expect('responder', 1);
    try {
      this.localEphemeral = this.nextKey();
      const publicKey = x25519.getPublicKey(this.localEphemeral);
      this.mixHash(publicKey);
      this.mixKey(diffieHellman(this.localEphemeral, this.remoteEphemeral!));
      const message = concat([publicKey, this.encryptAndHash(payload)]);
      this.step = 2;
      return { message, complete: this.split() };
    } catch (error) {
      return this.fail(error);
    }
  }

  /** 发起方读入 `<- e, ee`，同时得到载荷与完成后的两个方向。 */
  readSecondMessage(message: Uint8Array): { payload: Uint8Array; complete: NkComplete } {
    this.expect('initiator', 1);
    try {
      if (message.length < KEY_LENGTH + TAG_LENGTH)
        throw new ProtocolError('NOISE_HANDSHAKE_FAILED');
      this.remoteEphemeral = message.slice(0, KEY_LENGTH);
      this.mixHash(this.remoteEphemeral);
      this.mixKey(diffieHellman(this.localEphemeral!, this.remoteEphemeral));
      const payload = this.decryptAndHash(message.subarray(KEY_LENGTH));
      this.step = 2;
      return { payload, complete: this.split() };
    } catch (error) {
      return this.fail(error);
    }
  }

  private expect(role: NoiseRole, step: number): void {
    if (this.failed) throw new ProtocolError('NOISE_HANDSHAKE_FAILED');
    if (this.role !== role || this.step !== step) throw new ProtocolError('NOISE_HANDSHAKE_STATE');
  }

  private fail(error: unknown): never {
    this.failed = true;
    this.clearSecrets();
    if (error instanceof ProtocolError) throw error;
    // 第三方实现抛出的原始错误可能带有密钥相关信息，统一换成稳定错误码。
    throw new ProtocolError('NOISE_HANDSHAKE_FAILED');
  }

  private nextKey(): Uint8Array {
    if (this.ephemeralKey) {
      if (this.ephemeralKey.length !== KEY_LENGTH) throw new ProtocolError('NOISE_INVALID_KEY');
      return new Uint8Array(this.ephemeralKey);
    }
    if (!this.random) throw new ProtocolError('RANDOM_UNAVAILABLE');
    return new Uint8Array(this.random.bytes(KEY_LENGTH));
  }

  private mixHash(data: Uint8Array): void {
    this.handshakeHash = hash(this.handshakeHash, data);
  }

  private mixKey(material: Uint8Array | null): void {
    if (material === null) throw new ProtocolError('NOISE_INVALID_DH');
    const okm = noiseHkdf(this.chainingKey, material, 2);
    material.fill(0);
    this.chainingKey.fill(0);
    this.cipherKey?.fill(0);
    this.chainingKey = okm.subarray(0, KEY_LENGTH);
    this.cipherKey = okm.subarray(KEY_LENGTH);
    this.nonce = 0n;
  }

  private encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipherKey
      ? aeadEncrypt(this.cipherKey, this.nonce++, plaintext, this.handshakeHash)
      : plaintext;
    this.mixHash(ciphertext);
    return ciphertext;
  }

  private decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    if (!this.cipherKey) {
      this.mixHash(ciphertext);
      return ciphertext;
    }
    const plaintext = aeadDecrypt(this.cipherKey, this.nonce, ciphertext, this.handshakeHash);
    if (plaintext === null) throw new ProtocolError('NOISE_HANDSHAKE_FAILED');
    this.nonce++;
    this.mixHash(ciphertext);
    return plaintext;
  }

  /** 只清零握手自有的临时材料，调用方的静态密钥和向量输入仍须可复用。 */
  private clearSecrets(): void {
    this.localEphemeral?.fill(0);
    this.chainingKey.fill(0);
    this.cipherKey?.fill(0);
  }

  /** Split()：从链式密钥派生两把传输密钥，发起方用第一把发送，响应方用第二把发送。 */
  private split(): NkComplete {
    const [first, second] = splitKeys(this.chainingKey);
    this.clearSecrets();
    return {
      handshakeHash: this.handshakeHash,
      hostStaticKey: this.hostStaticKey,
      send: new TransportCipher(this.role === 'initiator' ? first : second),
      receive: new TransportCipher(this.role === 'initiator' ? second : first),
    };
  }
}

function splitKeys(chainingKey: Uint8Array): [Uint8Array, Uint8Array] {
  const okm = noiseHkdf(chainingKey, new Uint8Array(0), 2);
  return [okm.subarray(0, KEY_LENGTH), okm.subarray(KEY_LENGTH)];
}
