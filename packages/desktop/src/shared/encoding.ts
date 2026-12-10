const sharedTextEncoder = new TextEncoder();
const nodeBuffer = (
  globalThis as { readonly Buffer?: { byteLength(input: string, encoding: 'utf8'): number } }
).Buffer;

/**
 * 计算任意 JSON 可序列化值的 UTF-8 编码字节数（用于中文和 emoji 预算，不按 JavaScript UTF-16 字符长度计数）。
 *
 * 设计取舍：在 Node 宿主侧优先复用 `Buffer.byteLength` 避免临时 `Uint8Array` 分配，
 * 在浏览器渲染进程回退至共享 `TextEncoder` 且不依赖 `@types/node` 全局类型。
 */
export function encodedBytes(value: unknown): number {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  if (nodeBuffer) {
    return nodeBuffer.byteLength(serialized, 'utf8');
  }
  return sharedTextEncoder.encode(serialized).byteLength;
}
