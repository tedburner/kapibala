import { isUtf8 } from 'node:buffer';

/** RFC 6455 §5.5。只接受已定义的控制帧，在读取扩展长度或等待载荷前拒绝分片和超长声明。 */
export function validControlHeader(opcode: number, final: boolean, length: number): boolean {
  return final && length <= 125 && (opcode === 0x8 || opcode === 0x9 || opcode === 0xa);
}

/** 关闭帧可以为空。非空时校验网络字节序状态码和 UTF-8 原因，不向对端或日志回显原文。 */
export function closePayloadError(payload: Buffer): 'PROTOCOL_ERROR' | 'INVALID_UTF8' | undefined {
  if (payload.length === 0) return;
  if (payload.length === 1) return 'PROTOCOL_ERROR';
  const code = payload.readUInt16BE(0);
  const standard = (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014);
  if (!standard && (code < 3000 || code > 4999)) return 'PROTOCOL_ERROR';
  if (!isUtf8(payload.subarray(2))) return 'INVALID_UTF8';
}
