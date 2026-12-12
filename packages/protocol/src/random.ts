import { sha256 } from '@noble/hashes/sha2.js';
import { concat } from './bytes.js';

/**
 * 平台随机源。
 * 前置约束：握手临时密钥与设备密钥都必须来自 CSPRNG；实现不自带随机数生成，只接受注入。
 * 设计取舍：Node、Electron、Workers 有全局 `crypto.getRandomValues`，Hermes 未必有，
 *   所以缺口由平台适配器补齐，而不是在协议层退回到 Math.random 一类的弱随机。
 */
export interface RandomSource {
  /** 返回恰好 `length` 个随机字节的新数组。 */
  bytes(length: number): Uint8Array;
}

interface WebCryptoLike {
  getRandomValues<T extends Uint8Array>(array: T): T;
}

/**
 * 使用运行时的 Web Crypto 作为随机源。
 * 失败边界：运行时没有 `getRandomValues` 时抛 RANDOM_UNAVAILABLE，由调用方决定关闭远程功能；
 *   绝不返回可预测的字节。
 */
export function platformRandom(): RandomSource {
  const source = (globalThis as { crypto?: WebCryptoLike }).crypto;
  if (!source || typeof source.getRandomValues !== 'function')
    throw new Error('RANDOM_UNAVAILABLE');
  return {
    bytes(length: number) {
      return source.getRandomValues(new Uint8Array(length));
    },
  };
}

/**
 * 确定性随机源：按 SHA-256(种子 || 计数) 展开的字节流。
 * 前置约束：只用于测试向量与离线演算，不得进入任何生产路径。
 * 设计取舍：用哈希展开而不是回放固定字节，任意长度的请求都得到同一结果，跨平台可复现。
 */
export class DeterministicRandom implements RandomSource {
  private blocks = 0;
  constructor(private readonly seed: Uint8Array) {}

  bytes(length: number): Uint8Array {
    const out = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      const counter = new Uint8Array(4);
      new DataView(counter.buffer).setUint32(0, this.blocks++);
      const block = sha256(concat([this.seed, counter]));
      const take = Math.min(block.length, length - filled);
      out.set(block.subarray(0, take), filled);
      filled += take;
    }
    return out;
  }
}
