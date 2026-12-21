/**
 * 协议层统一按 `Uint8Array` 而不是 `Buffer` 工作。
 * 设计取舍：同一份产物要在 Node、Electron、Workers 与 Hermes 里运行，不依赖任何单平台的字节类型。
 */

/** 把多段字节顺序拼接成新数组；空段跳过，单段直接复制，避免为一次拼接反复分配。 */
export function concat(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** 定长时间比较；长度不同直接返回 false，不泄露首个不同字节的位置。 */
export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index++)
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return diff === 0;
}

/** 小写十六进制；用于日志脱敏摘要与测试向量，不用于身份比较。 */
export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/**
 * 解析十六进制串。
 * 失败边界：长度为奇数、含非十六进制字符或含前后空白一律抛错，不做宽容补齐——
 *   密钥与指纹的输入一旦被静默修正，就会把「写错一位」变成「用了另一把密钥」。
 */
export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error('INVALID_HEX');
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index++)
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return out;
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

/** UTF-8 编码；复用模块级 `TextEncoder` 实例以避免高频帧分配。 */
export function utf8(text: string): Uint8Array {
  return UTF8_ENCODER.encode(text);
}

/** UTF-8 解码；复用模块级 `TextDecoder` 实例，非法序列被替换而不是抛错。 */
export function fromUtf8(bytes: Uint8Array): string {
  return UTF8_DECODER.decode(bytes);
}

/** 取子段并复制：切断与原缓冲区的共享，避免调用方复用大缓冲时子段内容被覆写。 */
export function sliceCopy(bytes: Uint8Array, start: number, end = bytes.length): Uint8Array {
  return bytes.slice(start, end);
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function buildDecodeTable(alphabet: string): Int8Array {
  const table = new Int8Array(128);
  table.fill(-1);
  for (let i = 0; i < alphabet.length; i++) {
    table[alphabet.charCodeAt(i)] = i;
  }
  return table;
}

const BASE64_ENCODE_CODES = Uint8Array.from(BASE64_ALPHABET, (ch) => ch.charCodeAt(0));
const BASE64URL_ENCODE_CODES = Uint8Array.from(BASE64URL_ALPHABET, (ch) => ch.charCodeAt(0));
const BASE64_DECODE_TABLE = buildDecodeTable(BASE64_ALPHABET);
const BASE64URL_DECODE_TABLE = buildDecodeTable(BASE64URL_ALPHABET);

/** 分块转字符串时的单块长度上限，避开引擎 `String.fromCharCode` 参数栈限制。 */
const STRING_CHUNK_SIZE = 0x4000;

function encodeBase64WithCodes(bytes: Uint8Array, codes: Uint8Array, pad: boolean): string {
  if (bytes.length === 0) return '';
  const fullTriples = Math.floor(bytes.length / 3);
  const rem = bytes.length - fullTriples * 3;
  const outLen = fullTriples * 4 + (rem === 0 ? 0 : pad ? 4 : rem + 1);
  const out = new Uint8Array(outLen);
  let di = 0;
  let si = 0;
  const limit = fullTriples * 3;
  while (si < limit) {
    const triple = (bytes[si++]! << 16) | (bytes[si++]! << 8) | bytes[si++]!;
    out[di++] = codes[(triple >> 18) & 0x3f]!;
    out[di++] = codes[(triple >> 12) & 0x3f]!;
    out[di++] = codes[(triple >> 6) & 0x3f]!;
    out[di++] = codes[triple & 0x3f]!;
  }
  if (rem === 1) {
    const b0 = bytes[si]!;
    out[di++] = codes[(b0 >> 2) & 0x3f]!;
    out[di++] = codes[(b0 << 4) & 0x3f]!;
    if (pad) {
      out[di++] = 61; // '='
      out[di++] = 61;
    }
  } else if (rem === 2) {
    const pair = (bytes[si]! << 8) | bytes[si + 1]!;
    out[di++] = codes[(pair >> 10) & 0x3f]!;
    out[di++] = codes[(pair >> 4) & 0x3f]!;
    out[di++] = codes[(pair << 2) & 0x3f]!;
    if (pad) out[di++] = 61;
  }
  if (outLen <= STRING_CHUNK_SIZE) {
    return String.fromCharCode(...out);
  }
  const chunks: string[] = [];
  for (let offset = 0; offset < outLen; offset += STRING_CHUNK_SIZE) {
    chunks.push(
      String.fromCharCode(...out.subarray(offset, Math.min(offset + STRING_CHUNK_SIZE, outLen))),
    );
  }
  return chunks.join('');
}

function decodeBase64WithTable(value: string, table: Int8Array, pad: boolean): Uint8Array {
  let cleanLen = value.length;
  if (pad) {
    if (cleanLen % 4 !== 0) throw new Error('INVALID_BASE64');
    let padLen = 0;
    while (padLen < cleanLen && value.charCodeAt(cleanLen - 1 - padLen) === 61) {
      padLen++;
    }
    if (padLen > 2) throw new Error('INVALID_BASE64');
    cleanLen -= padLen;
  } else if (value.includes('=')) {
    throw new Error('INVALID_BASE64');
  }
  if (cleanLen % 4 === 1) throw new Error('INVALID_BASE64');
  const out = new Uint8Array(Math.floor((cleanLen * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (let i = 0; i < cleanLen; i++) {
    const code = value.charCodeAt(i);
    const digit = code < 128 ? table[code]! : -1;
    if (digit < 0) throw new Error('INVALID_BASE64');
    buffer = (buffer << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (buffer >> bits) & 0xff;
    }
  }
  // 严格校验未消费尾位必须全为 0，消除公钥/邀请码等固定字节串的 Base64 编码延展性。
  if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) {
    throw new Error('INVALID_BASE64');
  }
  return out.subarray(0, index);
}

/** 标准 Base64 编码；零平台依赖，O(N) 码点表查表编码。 */
export function toBase64(bytes: Uint8Array): string {
  return encodeBase64WithCodes(bytes, BASE64_ENCODE_CODES, true);
}

/** 标准 Base64 解码；非法字符、错误填充或非零尾位直接抛 `INVALID_BASE64`。 */
export function fromBase64(value: string): Uint8Array {
  return decodeBase64WithTable(value, BASE64_DECODE_TABLE, true);
}

/** 无填充 Base64URL 编码；用于邀请链接参数与公钥指纹序列化。 */
export function toBase64Url(bytes: Uint8Array): string {
  return encodeBase64WithCodes(bytes, BASE64URL_ENCODE_CODES, false);
}

/** 无填充 Base64URL 解码；含填充字符、非法字符或非零尾位直接抛 `INVALID_BASE64`。 */
export function fromBase64Url(value: string): Uint8Array {
  return decodeBase64WithTable(value, BASE64URL_DECODE_TABLE, false);
}
