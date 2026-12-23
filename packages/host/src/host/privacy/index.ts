import type { EventLogger } from '@kiturone/kapibala';
import {
  DEFAULT_PRIVACY_SCAN_TIMEOUT_MS,
  MAX_PRIVACY_PLACEHOLDER_LENGTH,
  MAX_PRIVACY_VAULT_ENTRIES,
  PRIVACY_PLACEHOLDER_REGEX,
  PrivacySessionVault,
  type PrivacyVaultEntryView,
  type PrivacyVaultSummary,
  clearSessionPrivacyVault,
  getOrCreateSessionPrivacyVault,
  getSessionPrivacySummary,
} from './engine.js';
import { PrivacyRedactingProvider, type PrivacyRedactingProviderOptions } from './provider.js';
import {
  type PrivacyCustomRule,
  type PrivacyMatch,
  type PrivacyRedactionConfig,
  type PrivacyRuleCategory,
  compileCustomRule,
  scanPrivacyMatches,
} from './rules.js';
import { StreamingPutbackTransformer } from './stream-putback.js';

/** 离线试测隐私脱敏结果（纯内存试跑，不发网络请求、不落盘）。 */
export interface PrivacyPreviewResult {
  readonly redactedText: string;
  readonly restoredText: string;
  readonly summary: PrivacyVaultSummary;
}

/**
 * 供桌面隐私设置页与 CLI 诊断使用的离线试测接口：使用临时内存表验证规则命中与无损回填效果。
 */
export function previewPrivacyRedaction(
  sampleText: string,
  config: PrivacyRedactionConfig,
): PrivacyPreviewResult {
  const vault = new PrivacySessionVault();
  const effective: PrivacyRedactionConfig = { ...config, enabled: true };
  const { text: redactedText } = vault.redactText(sampleText, effective);
  const restoredText = vault.unmaskText(redactedText);
  const summary = vault.getSummary();
  vault.clear();
  return { redactedText, restoredText, summary };
}

/** 记录用户更新全局隐私脱敏配置的审计事件（仅记录布尔状态与类别数，不记录自定义敏感词原文）。 */
export async function auditPrivacyConfigUpdated(
  logger: EventLogger | undefined,
  config: PrivacyRedactionConfig,
  sessionId = 'global',
): Promise<void> {
  if (!logger) return;
  await logger.recordAudit({
    level: 'info',
    event: 'privacy.config_updated',
    domain: 'host.privacy',
    sessionId,
    fields: {
      privacyEnabled: config.enabled,
      categoryCount:
        (config.secrets !== false ? 1 : 0) +
        (config.pii !== false ? 1 : 0) +
        ((config.customWords?.length ?? 0) + (config.customRules?.length ?? 0) > 0 ? 1 : 0),
    },
  });
}

export {
  DEFAULT_PRIVACY_SCAN_TIMEOUT_MS,
  MAX_PRIVACY_PLACEHOLDER_LENGTH,
  MAX_PRIVACY_VAULT_ENTRIES,
  PRIVACY_PLACEHOLDER_REGEX,
  PrivacyRedactingProvider,
  PrivacySessionVault,
  StreamingPutbackTransformer,
  clearSessionPrivacyVault,
  compileCustomRule,
  getOrCreateSessionPrivacyVault,
  getSessionPrivacySummary,
  scanPrivacyMatches,
  type PrivacyCustomRule,
  type PrivacyMatch,
  type PrivacyRedactingProviderOptions,
  type PrivacyRedactionConfig,
  type PrivacyRuleCategory,
  type PrivacyVaultEntryView,
  type PrivacyVaultSummary,
};
