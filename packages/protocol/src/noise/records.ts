import { concat } from '../bytes.js';
import { ProtocolError, TAG_LENGTH } from './primitives.js';
import type { TransportCipher } from './transport.js';

/** 长度前缀固定 4 字节大端。 */
export const RECORD_HEADER_LENGTH = 4;
/** 单条记录明文上限 48 KiB：历史与快照必须按它分片。 */
export const MAX_RECORD_PLAINTEXT = 48 * 1024;
/** 单条记录密文上限：明文加认证标签。 */
export const MAX_RECORD_CIPHERTEXT = MAX_RECORD_PLAINTEXT + TAG_LENGTH;
/** 长度前缀加密文的最长帧，低于 Relay 的 64 KiB 转发上限。 */
export const MAX_RECORD_FRAME = RECORD_HEADER_LENGTH + MAX_RECORD_CIPHERTEXT;

/**
 * 封装一条记录：4 字节大端密文长度加密文。
 * 失败边界：明文超过上限抛 RECORD_TOO_LARGE，调用方必须先分片，不静默截断。
 */
export function sealRecord(
  cipher: TransportCipher,
  plaintext: Uint8Array,
  maxPlaintext = MAX_RECORD_PLAINTEXT,
): Uint8Array {
  if (plaintext.length > maxPlaintext) throw new ProtocolError('RECORD_TOO_LARGE');
  const ciphertext = cipher.encrypt(plaintext);
  const frame = new Uint8Array(RECORD_HEADER_LENGTH + ciphertext.length);
  new DataView(frame.buffer).setUint32(0, ciphertext.length, false);
  frame.set(ciphertext, RECORD_HEADER_LENGTH);
  return frame;
}

/** 拆开一条记录；认证失败抛 RECORD_AUTH_FAILED，调用方必须关闭通道而不是跳过这一条。 */
export function openRecord(cipher: TransportCipher, ciphertext: Uint8Array): Uint8Array {
  const plaintext = cipher.decrypt(ciphertext);
  if (plaintext === null) throw new ProtocolError('RECORD_AUTH_FAILED');
  return plaintext;
}

/**
 * 把任意长度的字节流切成完整的密文记录。
 * 前置约束：只按长度前缀切分，不解密；握手消息不经这里，直接整帧交给握手状态机。
 * 失败边界：声明长度小于一个标签或超过上限时抛 RECORD_TOO_LARGE 并丢弃缓冲——长度字段在认证范围之外，
 *   必须在读到正文之前就拒绝，否则对端可以用一个超大长度让本端无限缓存。
 */
export class RecordParser {
  private buffer: Uint8Array = new Uint8Array(0);

  constructor(private readonly maxPlaintext = MAX_RECORD_PLAINTEXT) {}

  /** 当前已缓存、尚未组成完整记录的字节数；供传输层做背压判断。 */
  get pending(): number {
    return this.buffer.length;
  }

  push(chunk: Uint8Array): Uint8Array[] {
    this.buffer = this.buffer.length === 0 ? chunk : concat([this.buffer, chunk]);
    const records: Uint8Array[] = [];
    let offset = 0;
    while (this.buffer.length - offset >= RECORD_HEADER_LENGTH) {
      const length = new DataView(this.buffer.buffer, this.buffer.byteOffset + offset, 4).getUint32(
        0,
        false,
      );
      if (length < TAG_LENGTH || length > this.maxPlaintext + TAG_LENGTH) {
        this.buffer = new Uint8Array(0);
        throw new ProtocolError('RECORD_TOO_LARGE');
      }
      if (this.buffer.length - offset - RECORD_HEADER_LENGTH < length) break;
      records.push(
        this.buffer.slice(offset + RECORD_HEADER_LENGTH, offset + RECORD_HEADER_LENGTH + length),
      );
      offset += RECORD_HEADER_LENGTH + length;
    }
    // 复制剩余部分，释放已消费前缀对整段缓冲的引用。
    this.buffer = this.buffer.slice(offset);
    return records;
  }

  reset(): void {
    this.buffer = new Uint8Array(0);
  }
}

/**
 * 握手后的记录读写器：把字节流解成记录并逐条解密。
 * 失败边界：任何一条记录认证失败都会抛错并清空缓冲，之后实例不再可用——随机数隐含在顺序里，
 *   丢一条后续全部失步，继续解密没有意义。
 */
export class RecordReader {
  private readonly parser: RecordParser;
  private failed = false;

  constructor(
    private readonly cipher: TransportCipher,
    maxPlaintext = MAX_RECORD_PLAINTEXT,
  ) {
    this.parser = new RecordParser(maxPlaintext);
  }

  push(chunk: Uint8Array): Uint8Array[] {
    if (this.failed) throw new ProtocolError('RECORD_AUTH_FAILED');
    try {
      return this.parser.push(chunk).map((record) => openRecord(this.cipher, record));
    } catch (error) {
      this.failed = true;
      this.parser.reset();
      throw error;
    }
  }
}
