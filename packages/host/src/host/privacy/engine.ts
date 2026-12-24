import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  type PrivacyRedactionConfig,
  type PrivacyRuleCategory,
  scanPrivacyMatches,
} from './rules.js';

/** 进程级随机 HMAC 密钥：同一进程同会话内确定性生成占位符以保住 Prompt Cache，重启自动轮换。 */
const PROCESS_HMAC_KEY = randomBytes(32);

/** 单会话纯内存映射表上限；超限时严格 Fail-Closed 拒绝继续发送而非静默丢弃映射。 */
export const MAX_PRIVACY_VAULT_ENTRIES = 4_096;

/** 单次文本脱敏默认超时上限（毫秒）；超时触发 Fail-Closed。 */
export const DEFAULT_PRIVACY_SCAN_TIMEOUT_MS = 2_000;

/** 上下文窗口哈希长度（字节），用于识别回填过的历史位置，防止误伤模型自由文本。 */
const RESTORED_WINDOW_BYTES = 16;
/** 单会话回填上下文窗口哈希缓存上限，防止长会话无限增长。 */
const MAX_RESTORED_CONTEXT_HASHES = 8_192;

/** 单条脱敏观测记录（仅用于内存诊断与界面对照，默认仅暴露遮罩预览）。 */
export interface PrivacyVaultEntryView {
  readonly placeholder: string;
  readonly kind: string;
  readonly category: PrivacyRuleCategory;
  readonly maskedPreview: string;
  readonly hits: number;
}

/** 单会话脱敏观测统计摘要（不含任何明文原值）。 */
export interface PrivacyVaultSummary {
  readonly totalEntries: number;
  readonly secretHits: number;
  readonly piiHits: number;
  readonly customHits: number;
  readonly entries: readonly PrivacyVaultEntryView[];
}

/** 占位符格式匹配正则：`{{KPBL_<KIND>_<8hex>}}`。 */
export const PRIVACY_PLACEHOLDER_REGEX = /\{\{KPBL_[A-Z0-9_]{1,16}_[0-9a-f]{8}\}\}/g;

/** 占位符最大长度（供流式回填滑动窗口使用）。 */
export const MAX_PRIVACY_PLACEHOLDER_LENGTH = 36;

function maskPreview(value: string): string {
  const chars = Array.from(value);
  if (chars.length <= 6) return '****';
  if (chars.length <= 10) return `${chars.slice(0, 2).join('')}****${chars.slice(-2).join('')}`;
  return `${chars.slice(0, 3).join('')}…${chars.slice(-3).join('')}`;
}

/**
 * 单会话纯内存隐私脱敏映射表（原值严禁落盘、严禁进日志）。
 *
 * 设计取舍：
 * - 同原值始终经进程级 HMAC 映射到唯一确定性占位符，确保多轮历史前缀一致、不击穿服务端 Prompt Cache；
 * - 同步维护 16 字节前导窗口哈希（只存哈希不存原值），用于精确跟踪回填点并防止破坏 Anthropic/Gemini 签名。
 */
export class PrivacySessionVault {
  private readonly valueToPlaceholder = new Map<string, string>();
  private readonly placeholderToValue = new Map<string, string>();
  private readonly metaByPlaceholder = new Map<
    string,
    { kind: string; category: PrivacyRuleCategory; maskedPreview: string; hits: number }
  >();
  private readonly restoredContextHashes = new Set<string>();
  private readonly hmacKey: Buffer;

  constructor(hmacKey: Buffer = PROCESS_HMAC_KEY) {
    this.hmacKey = hmacKey;
  }

  /** 为单个敏感原值登记或复用确定性占位符；超上限抛出异常触发 Fail-Closed。 */
  register(value: string, kind: string, category: PrivacyRuleCategory): string {
    const existing = this.valueToPlaceholder.get(value);
    if (existing) {
      const meta = this.metaByPlaceholder.get(existing);
      if (meta) meta.hits += 1;
      return existing;
    }
    if (this.placeholderToValue.size >= MAX_PRIVACY_VAULT_ENTRIES) {
      throw new Error(
        `单会话隐私脱敏映射已达上限（${MAX_PRIVACY_VAULT_ENTRIES} 条），已按 Fail-Closed 策略中止请求。`,
      );
    }
    const safeKind =
      kind
        .replace(/[^A-Z0-9_]/gi, '_')
        .toUpperCase()
        .slice(0, 16) || 'SECRET';
    let placeholder = '';
    for (let attempt = 0; attempt < 16; attempt++) {
      const salt = attempt === 0 ? `${safeKind}:${value}` : `${safeKind}:${attempt}:${value}`;
      const digest = createHmac('sha256', this.hmacKey).update(salt).digest('hex').slice(0, 8);
      const candidate = `{{KPBL_${safeKind}_${digest}}}`;
      const occupied = this.placeholderToValue.get(candidate);
      if (occupied === undefined || occupied === value) {
        placeholder = candidate;
        break;
      }
    }
    if (!placeholder) {
      throw new Error('隐私脱敏占位符哈希冲突超出重试上限，已按 Fail-Closed 策略中止请求。');
    }

    this.valueToPlaceholder.set(value, placeholder);
    this.placeholderToValue.set(placeholder, value);
    this.metaByPlaceholder.set(placeholder, {
      kind: safeKind,
      category,
      maskedPreview: maskPreview(value),
      hits: 1,
    });
    return placeholder;
  }

  /** 查询占位符对应的明文原值；未登记时返回 undefined。 */
  resolve(placeholder: string): string | undefined {
    return this.placeholderToValue.get(placeholder);
  }

  /** 记录一次回填位置的 16 字节上下文窗口哈希（只存哈希，零明文留痕）。 */
  recordRestoredContext(prefixBeforeValue: string, value: string): void {
    const windowTail = prefixBeforeValue.slice(-RESTORED_WINDOW_BYTES);
    const hash = createHash('sha256')
      .update(`${windowTail}\u0000${value}`)
      .digest('hex')
      .slice(0, 16);
    if (this.restoredContextHashes.size >= MAX_RESTORED_CONTEXT_HASHES) {
      const oldest = this.restoredContextHashes.values().next().value;
      if (oldest !== undefined) this.restoredContextHashes.delete(oldest);
    }
    this.restoredContextHashes.add(hash);
  }

  /** 判断某处文本是否匹配已记录的回填上下文窗口。 */
  hasRestoredContext(prefixBeforeValue: string, value: string): boolean {
    const windowTail = prefixBeforeValue.slice(-RESTORED_WINDOW_BYTES);
    const hash = createHash('sha256')
      .update(`${windowTail}\u0000${value}`)
      .digest('hex')
      .slice(0, 16);
    return this.restoredContextHashes.has(hash);
  }

  /**
   * 扫描并脱敏单段文本；返回脱敏后文本及分类命中计数。
   * 扫描超时或规则异常直接抛出，由上层执行 Fail-Closed 阻断。
   */
  redactText(
    text: string,
    config: PrivacyRedactionConfig,
    timeoutMs = DEFAULT_PRIVACY_SCAN_TIMEOUT_MS,
    deadlineOverrideMs?: number,
  ): {
    text: string;
    hits: { total: number; secrets: number; pii: number; custom: number };
  } {
    if (!text) {
      return { text, hits: { total: 0, secrets: 0, pii: 0, custom: 0 } };
    }
    const deadlineMs = deadlineOverrideMs ?? Date.now() + timeoutMs;
    const matches = scanPrivacyMatches(text, config, deadlineMs);
    if (matches.length === 0) {
      return { text, hits: { total: 0, secrets: 0, pii: 0, custom: 0 } };
    }

    let cursor = 0;
    let out = '';
    const hits = { total: 0, secrets: 0, pii: 0, custom: 0 };

    for (const match of matches) {
      out += text.slice(cursor, match.start);
      const placeholder = this.register(match.value, match.kind, match.category);
      out += placeholder;
      cursor = match.end;
      hits.total += 1;
      hits[match.category] += 1;
    }
    out += text.slice(cursor);
    return { text: out, hits };
  }

  /** 将完整字符串中的全部已登记占位符无损还原为原值，并记录 16B 回填窗口哈希。 */
  unmaskText(text: string): string {
    if (!text || this.placeholderToValue.size === 0 || !text.includes('{{KPBL_')) {
      return text;
    }
    return text.replace(PRIVACY_PLACEHOLDER_REGEX, (placeholder, offset: number) => {
      const original = this.placeholderToValue.get(placeholder);
      if (original === undefined) return placeholder;
      this.recordRestoredContext(text.slice(0, offset), original);
      return original;
    });
  }

  /** 深度无损还原对象/数组中的字符串字段（用于 `tool_call_finish.input`）。 */
  unmaskValue<T>(value: T): T {
    if (this.placeholderToValue.size === 0) return value;
    if (typeof value === 'string') {
      return this.unmaskText(value) as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.unmaskValue(item)) as T;
    }
    if (value && typeof value === 'object') {
      const result: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value)) {
        result[key] = this.unmaskValue(val);
      }
      return result as T;
    }
    return value;
  }

  /** 导出当前会话的脱敏观测摘要（默认仅暴露遮罩预览，不泄露完整原值）。 */
  getSummary(): PrivacyVaultSummary {
    let secretHits = 0;
    let piiHits = 0;
    let customHits = 0;
    const entries: PrivacyVaultEntryView[] = [];
    for (const [placeholder, meta] of this.metaByPlaceholder) {
      if (meta.category === 'secrets') secretHits += meta.hits;
      else if (meta.category === 'pii') piiHits += meta.hits;
      else customHits += meta.hits;
      entries.push({
        placeholder,
        kind: meta.kind,
        category: meta.category,
        maskedPreview: meta.maskedPreview,
        hits: meta.hits,
      });
    }
    return {
      totalEntries: entries.length,
      secretHits,
      piiHits,
      customHits,
      entries,
    };
  }

  /** 释放内存中的全部映射，会话关闭时调用。 */
  clear(): void {
    this.valueToPlaceholder.clear();
    this.placeholderToValue.clear();
    this.metaByPlaceholder.clear();
    this.restoredContextHashes.clear();
  }
}

/** 进程内有界活跃会话脱敏表注册表（最多保留 64 个活跃会话，纯内存零落盘）。 */
const MAX_ACTIVE_PRIVACY_VAULTS = 64;
const sessionPrivacyVaults = new Map<string, PrivacySessionVault>();

/** 按 `sessionId` 复用或创建进程内纯内存脱敏映射表，保证同会话多轮占位符与观测统计一致。 */
export function getOrCreateSessionPrivacyVault(sessionId: string): PrivacySessionVault {
  const existing = sessionPrivacyVaults.get(sessionId);
  if (existing) {
    sessionPrivacyVaults.delete(sessionId);
    sessionPrivacyVaults.set(sessionId, existing);
    return existing;
  }
  if (sessionPrivacyVaults.size >= MAX_ACTIVE_PRIVACY_VAULTS) {
    const oldestKey = sessionPrivacyVaults.keys().next().value;
    if (oldestKey !== undefined) {
      sessionPrivacyVaults.get(oldestKey)?.clear();
      sessionPrivacyVaults.delete(oldestKey);
    }
  }
  const vault = new PrivacySessionVault();
  sessionPrivacyVaults.set(sessionId, vault);
  return vault;
}

/** 读取指定会话的脱敏命中统计摘要（仅含占位符与遮罩预览，零明文原值）。 */
export function getSessionPrivacySummary(sessionId: string): PrivacyVaultSummary {
  const vault = sessionPrivacyVaults.get(sessionId);
  if (!vault) {
    return { totalEntries: 0, secretHits: 0, piiHits: 0, customHits: 0, entries: [] };
  }
  return vault.getSummary();
}

/** 清理并释放指定会话的内存脱敏映射表（会话关闭或归档时调用）。 */
export function clearSessionPrivacyVault(sessionId: string): void {
  const vault = sessionPrivacyVaults.get(sessionId);
  if (!vault) return;
  vault.clear();
  sessionPrivacyVaults.delete(sessionId);
}
