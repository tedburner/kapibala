import {
  MAX_PRIVACY_PLACEHOLDER_LENGTH,
  PRIVACY_PLACEHOLDER_REGEX,
  type PrivacySessionVault,
} from './engine.js';

/** 判断尾串是否可能是 `{{KPBL_...}}` 的合法未闭合前缀。 */
function findPendingPrefixStart(text: string): number {
  const maxCheck = Math.min(text.length, MAX_PRIVACY_PLACEHOLDER_LENGTH - 1);
  const startFloor = text.length - maxCheck;
  for (let i = Math.max(0, startFloor); i < text.length; i++) {
    const suffix = text.slice(i);
    if ('{{KPBL_'.startsWith(suffix)) {
      return i;
    }
    if (
      suffix.startsWith('{{KPBL_') &&
      !suffix.includes('}}') &&
      /^\{\{KPBL_[A-Z0-9_]*[0-9a-f]*\}?$/.test(suffix)
    ) {
      return i;
    }
  }
  return -1;
}

/** 将回填原值按 JSON 字符串字面量转义（不含外层双引号），保证 `tool_call_delta` JSON 流不损坏。 */
function escapeForJsonString(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

/**
 * 流式占位符无损回填器：安全处理跨 SSE chunk 拆分的 `{{KPBL_<KIND>_<8hex>}}` 占位符。
 *
 * 前置约束：
 * - 常规文本增量即时透传，仅在尾部出现潜在 `{{KPBL_` 未闭合前缀时暂存最多 35 字节；
 * - 流结束时必须调用 `flush()` 输出剩余缓冲，避免丢字；
 * - `jsonStringMode = true` 时（用于 `tool_call_delta`），替换后的原值自动做 JSON 转义。
 */
export class StreamingPutbackTransformer {
  private pending = '';
  private recentTail = '';

  constructor(
    private readonly vault: PrivacySessionVault,
    private readonly jsonStringMode = false,
  ) {}

  /** 推入下一个流式分块，返回可安全立即发送给上游的已回填文本。 */
  push(chunk: string): string {
    if (!chunk) return '';
    const combined = this.pending + chunk;
    const prefixStart = findPendingPrefixStart(combined);
    let ready: string;
    if (prefixStart >= 0) {
      ready = combined.slice(0, prefixStart);
      this.pending = combined.slice(prefixStart);
    } else {
      ready = combined;
      this.pending = '';
    }
    return this.replaceKnown(ready);
  }

  /** 在流结束或块边界刷出全部暂存残余文本。 */
  flush(): string {
    if (!this.pending) return '';
    const remaining = this.pending;
    this.pending = '';
    return this.replaceKnown(remaining);
  }

  private replaceKnown(segment: string): string {
    if (!segment) return '';
    if (!segment.includes('{{KPBL_')) {
      this.recentTail = (this.recentTail + segment).slice(-32);
      return segment;
    }
    const replaced = segment.replace(PRIVACY_PLACEHOLDER_REGEX, (placeholder, offset: number) => {
      const original = this.vault.resolve(placeholder);
      if (original === undefined) return placeholder;
      const prefix = (this.recentTail + segment.slice(0, offset)).slice(-32);
      this.vault.recordRestoredContext(prefix, original);
      return this.jsonStringMode ? escapeForJsonString(original) : original;
    });
    this.recentTail = (this.recentTail + replaced).slice(-32);
    return replaced;
  }
}
