import type { ModelProfile } from '@kiturone/kapibala';
import type { VisionBridgeConfig } from './media/vision-bridge.js';
import type { PrivacyRedactionConfig } from './privacy/rules.js';

function parseEndpointUrl(raw: string | undefined): URL | undefined {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return undefined;
  try {
    return new URL(trimmed);
  } catch {
    return undefined;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

function hostMatchesDomain(hostname: string, domain: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === domain || lower.endsWith(`.${domain}`);
}

/**
 * 严格按解析后的 URL `hostname` 识别官方厂商族，避免子串匹配被恶意 URL 伪造跨厂商归族或绕过免脱敏。
 */
export function detectProviderFamilyByHostname(
  profile: ModelProfile,
):
  | 'deepseek'
  | 'anthropic'
  | 'google'
  | 'moonshot'
  | 'zhipu'
  | 'qwen'
  | 'ollama'
  | 'openai'
  | 'unknown' {
  const parsed = parseEndpointUrl(profile.baseURL);
  if (parsed) {
    const host = parsed.hostname.toLowerCase();
    if (hostMatchesDomain(host, 'deepseek.com')) return 'deepseek';
    if (hostMatchesDomain(host, 'anthropic.com')) return 'anthropic';
    if (host === 'generativelanguage.googleapis.com') return 'google';
    if (hostMatchesDomain(host, 'moonshot.cn') || hostMatchesDomain(host, 'moonshot.ai')) {
      return 'moonshot';
    }
    if (hostMatchesDomain(host, 'bigmodel.cn')) return 'zhipu';
    if (hostMatchesDomain(host, 'aliyuncs.com')) return 'qwen';
    if (
      isLoopbackHostname(host) &&
      (parsed.port === '11434' || profile.id.toLowerCase() === 'ollama')
    ) {
      return 'ollama';
    }
    if (hostMatchesDomain(host, 'openai.com')) return 'openai';
    return 'unknown';
  }
  if (!profile.baseURL?.trim() && profile.id.toLowerCase() === 'ollama') return 'ollama';
  return 'unknown';
}

/** 校验全局隐私脱敏配置字段类型，防止畸形配置在运行期静默失效或抛未预期异常。 */
export function validatePrivacyConfigFields(
  value: PrivacyRedactionConfig | undefined,
  onInvalid: (message: string) => never,
): void {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    onInvalid('privacy must be an object');
  }
  if (typeof value.enabled !== 'boolean') {
    onInvalid('privacy.enabled must be a boolean');
  }
  for (const key of [
    'secrets',
    'pii',
    'wordsAnyCase',
    'wordsWhole',
    'allowRawImagesToVision',
  ] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') {
      onInvalid(`privacy.${key} must be a boolean`);
    }
  }
  if (
    value.customWords !== undefined &&
    (!Array.isArray(value.customWords) ||
      value.customWords.length > 200 ||
      value.customWords.some((w) => typeof w !== 'string' || w.length > 128))
  ) {
    onInvalid('privacy.customWords must be a string array (<= 200 items, <= 128 chars each)');
  }
  if (
    value.unredactedProviders !== undefined &&
    (!Array.isArray(value.unredactedProviders) ||
      value.unredactedProviders.length > 100 ||
      value.unredactedProviders.some((p) => typeof p !== 'string' || p.length > 128))
  ) {
    onInvalid('privacy.unredactedProviders must be a string array (<= 100 items)');
  }
  if (value.customRules !== undefined) {
    if (!Array.isArray(value.customRules) || value.customRules.length > 64) {
      onInvalid('privacy.customRules must be an array (<= 64 rules)');
    }
    for (const rule of value.customRules) {
      if (
        !rule ||
        typeof rule !== 'object' ||
        typeof rule.id !== 'string' ||
        rule.id.length === 0 ||
        rule.id.length > 64 ||
        typeof rule.kind !== 'string' ||
        rule.kind.length === 0 ||
        rule.kind.length > 32 ||
        typeof rule.pattern !== 'string' ||
        rule.pattern.length === 0 ||
        rule.pattern.length > 256 ||
        (rule.flags !== undefined && (typeof rule.flags !== 'string' || rule.flags.length > 8))
      ) {
        onInvalid('privacy.customRules contains invalid rule entry');
      }
    }
  }
}

/** 校验全局视觉桥配置字段类型。 */
export function validateVisionBridgeConfigFields(
  value: VisionBridgeConfig | undefined,
  onInvalid: (message: string) => never,
): void {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    onInvalid('visionBridge must be an object');
  }
  if (
    typeof value.enabled !== 'boolean' ||
    typeof value.modelId !== 'string' ||
    value.modelId.length > 200
  ) {
    onInvalid('visionBridge.enabled and modelId are invalid');
  }
  if (
    value.concurrency !== undefined &&
    (!Number.isSafeInteger(value.concurrency) || value.concurrency < 1 || value.concurrency > 4)
  ) {
    onInvalid('visionBridge.concurrency must be an integer in [1, 4]');
  }
  if (
    value.timeoutMs !== undefined &&
    (!Number.isSafeInteger(value.timeoutMs) || value.timeoutMs < 5_000 || value.timeoutMs > 300_000)
  ) {
    onInvalid('visionBridge.timeoutMs must be in [5000, 300000]');
  }
  if (
    value.promptTemplate !== undefined &&
    (typeof value.promptTemplate !== 'string' || value.promptTemplate.length > 4_000)
  ) {
    onInvalid('visionBridge.promptTemplate must be a string (<= 4000 chars)');
  }
}

/** 新协议、预算和端点能力配置非法时必须中止加载，不能剔除用户覆盖后改用内置值。 */
export function validateProfileExtensionsFields(
  profile: ModelProfile,
  onInvalid: (message: string) => never,
): void {
  const invalid = (field: string): never =>
    onInvalid(`Invalid ${field} for model profile '${profile.id}'`);
  if (
    profile.maxOutputTokens !== undefined &&
    (!Number.isSafeInteger(profile.maxOutputTokens) || profile.maxOutputTokens <= 0)
  )
    invalid('maxOutputTokens');
  if (!['openai-compatible', 'anthropic', 'openai-responses'].includes(profile.provider))
    invalid('provider');
  if (
    profile.vendorName !== undefined &&
    (typeof profile.vendorName !== 'string' || profile.vendorName.length > 64)
  )
    invalid('vendorName');
  if (profile.disabled !== undefined && typeof profile.disabled !== 'boolean') invalid('disabled');
  if (profile.supportsVision !== undefined && typeof profile.supportsVision !== 'boolean')
    invalid('supportsVision');
  if (profile.pricing !== undefined) {
    const pricing = profile.pricing;
    if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) invalid('pricing');
    const allowedPricingKeys = [
      'currency',
      'inputPerMillion',
      'outputPerMillion',
      'cacheReadPerMillion',
      'cacheWritePerMillion',
    ];
    if (Object.keys(pricing).some((key) => !allowedPricingKeys.includes(key))) invalid('pricing');
    if (pricing.currency !== 'CNY' && pricing.currency !== 'USD') invalid('pricing.currency');
    for (const rateField of ['inputPerMillion', 'outputPerMillion'] as const) {
      const rate = pricing[rateField];
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0)
        invalid(`pricing.${rateField}`);
    }
    for (const optRate of ['cacheReadPerMillion', 'cacheWritePerMillion'] as const) {
      const rate = pricing[optRate];
      if (rate !== undefined && (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0))
        invalid(`pricing.${optRate}`);
    }
  }
  if (profile.chatCapabilities !== undefined) {
    const capabilities = profile.chatCapabilities;
    if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities))
      invalid('chatCapabilities');
    const booleans = [
      'supportsStreamingUsage',
      'supportsTemperature',
      'requiresDone',
      'replayReasoningContent',
    ] as const;
    if (Object.keys(capabilities).some((field) => !['maxTokensField', ...booleans].includes(field)))
      invalid('chatCapabilities');
    if (
      capabilities.maxTokensField !== undefined &&
      !['max_tokens', 'max_completion_tokens'].includes(capabilities.maxTokensField)
    )
      invalid('chatCapabilities.maxTokensField');
    for (const field of booleans)
      if (capabilities[field] !== undefined && typeof capabilities[field] !== 'boolean')
        invalid(`chatCapabilities.${field}`);
  }
}
