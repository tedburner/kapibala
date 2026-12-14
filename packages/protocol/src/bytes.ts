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
