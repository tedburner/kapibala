import { KEY_LENGTH, ProtocolError, aeadDecrypt, aeadEncrypt } from './primitives.js';

/** 单方向传输可用的最大随机数：计数到达后必须重新握手，不允许回绕。 */
const MAX_NONCE = (1n << 64n) - 1n;

/**
 * 握手后的单向传输密码：ChaCha20-Poly1305 加 64 位递增随机数。
 * 前置约束：随机数隐含在双方计数里，不随密文传输，所以同方向的密文必须按发送顺序到达；
 *   传输层要保证有序，一旦丢帧两端立即失步。
 * 失败边界：认证失败返回 null 且计数不前进，调用方必须关闭通道——继续解密只会在错误的随机数上反复失败；
 *   计数耗尽抛 NONCE_EXHAUSTED，由调用方发起新的握手。
 * 设计取舍：不做重排、重放窗口或自动 Rekey。首版的连接生命周期远小于 2^64 条记录，
 *   把这些机制留给传输层断开重连，比在密码层维护可变状态更容易审计。
 */
export class TransportCipher {
  private nonce = 0n;

  constructor(private readonly key: Uint8Array) {
    if (key.length !== KEY_LENGTH) throw new ProtocolError('INVALID_KEY');
  }

  /** 下一条待处理密文的随机数；仅供诊断，不参与任何协议字段。 */
  get sequence(): bigint {
    return this.nonce;
  }

  encrypt(plaintext: Uint8Array, associatedData?: Uint8Array): Uint8Array {
    if (this.nonce >= MAX_NONCE) throw new ProtocolError('NONCE_EXHAUSTED');
    return aeadEncrypt(this.key, this.nonce++, plaintext, associatedData);
  }

  decrypt(ciphertext: Uint8Array, associatedData?: Uint8Array): Uint8Array | null {
    if (this.nonce >= MAX_NONCE) throw new ProtocolError('NONCE_EXHAUSTED');
    const plaintext = aeadDecrypt(this.key, this.nonce, ciphertext, associatedData);
    if (plaintext !== null) this.nonce++;
    return plaintext;
  }
}

/** 一条通道的两个方向：`send` 用于本端发出，`receive` 用于本端收到的密文。 */
export interface TransportPair {
  readonly send: TransportCipher;
  readonly receive: TransportCipher;
}
