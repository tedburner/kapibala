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

/** UTF-8 编码；`TextEncoder` 在全部目标运行时都作为全局存在。 */
export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** UTF-8 解码；非法序列被替换而不是抛错，调用方若要求严格性须另行校验原文。 */
export function fromUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** 取子段并复制：切断与原缓冲区的共享，避免调用方复用大缓冲时子段内容被覆写。 */
export function sliceCopy(bytes: Uint8Array, start: number, end = bytes.length): Uint8Array {
  return bytes.slice(start, end);
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function encodeBase64WithAlphabet(bytes: Uint8Array, alphabet: string, pad: boolean): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += alphabet[(triple >> 18) & 0x3f];
    out += alphabet[(triple >> 12) & 0x3f];
    out += has1 ? alphabet[(triple >> 6) & 0x3f] : pad ? '=' : '';
    out += has2 ? alphabet[triple & 0x3f] : pad ? '=' : '';
  }
  return out;
}

function decodeBase64WithAlphabet(value: string, alphabet: string, pad: boolean): Uint8Array {
  let clean = value;
  if (pad) {
    if (value.length % 4 !== 0) throw new Error('INVALID_BASE64');
    const padMatch = /=*$/.exec(value);
    const padLen = padMatch ? padMatch[0].length : 0;
    if (padLen > 2) throw new Error('INVALID_BASE64');
    clean = value.slice(0, value.length - padLen);
    if (clean.includes('=')) throw new Error('INVALID_BASE64');
  } else {
    if (value.includes('=')) throw new Error('INVALID_BASE64');
  }
  if (clean.length % 4 === 1) throw new Error('INVALID_BASE64');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (let i = 0; i < clean.length; i++) {
    const digit = alphabet.indexOf(clean[i]!);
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

/** 标准 Base64 编码；零平台依赖，可在 Node、Browser、Workers 与 Hermes 一致运行。 */
export function toBase64(bytes: Uint8Array): string {
  return encodeBase64WithAlphabet(bytes, BASE64_ALPHABET, true);
}

/** 标准 Base64 解码；非法字符、错误填充或非零尾位直接抛 `INVALID_BASE64`。 */
export function fromBase64(value: string): Uint8Array {
  return decodeBase64WithAlphabet(value, BASE64_ALPHABET, true);
}

/** 无填充 Base64URL 编码；用于邀请链接参数与公钥指纹序列化。 */
export function toBase64Url(bytes: Uint8Array): string {
  return encodeBase64WithAlphabet(bytes, BASE64URL_ALPHABET, false);
}

/** 无填充 Base64URL 解码；含填充字符、非法字符或非零尾位直接抛 `INVALID_BASE64`。 */
export function fromBase64Url(value: string): Uint8Array {
  return decodeBase64WithAlphabet(value, BASE64URL_ALPHABET, false);
}
