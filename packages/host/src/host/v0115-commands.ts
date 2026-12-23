import {
  computeCatalogSuggestions,
  loadModelsDevCatalog,
  refreshModelsDevCatalog,
} from './catalog/index.js';
import {
  ChannelBridgeManager,
  type ChannelBridgeStatusView,
  loadChannelsConfig,
  saveChannelsConfig,
} from './channels/index.js';
import {
  buildAdvisorBriefing,
  generateHandoffBriefing,
  parseAdvisorInput,
  parseHandoffInput,
  pickAdvisorProfile,
  runAdvisor,
  runSideAsk,
} from './collaboration/index.js';
import {
  type ExternalCliHistoryCandidate,
  type ExternalCliHistorySource,
  importExternalCliHistory,
  scanExternalCliHistories,
} from './external/history-import.js';
import { type GitHubConfirmedWriteRequest, GitHubWorkbenchService } from './github/index.js';
import { type VisionBridgeConfig, sanitizeVisionBridgeConfig } from './media/vision-bridge.js';
import {
  addPoolAccount,
  loadCredentialPools,
  queryProviderBalance,
  removePoolAccount,
  resetPoolAccountStatus,
} from './pool/index.js';
import {
  type PrivacyRedactionConfig,
  auditPrivacyConfigUpdated,
  getSessionPrivacySummary,
  previewPrivacyRedaction,
} from './privacy/index.js';

/** v0.1.15 CLI 与桌面 Agent Host 共用的宿主能力聚合门面（避免膨胀 `internal.ts` 顶层导出行数）。 */
export const v0115HostApi = {
  // M0 协作与外部历史导入
  runSideAsk,
  runAdvisor,
  pickAdvisorProfile,
  buildAdvisorBriefing,
  parseAdvisorInput,
  generateHandoffBriefing,
  parseHandoffInput,
  scanExternalCliHistories,
  importExternalCliHistory,
  // M1 隐私脱敏
  previewPrivacyRedaction,
  auditPrivacyConfigUpdated,
  getSessionPrivacySummary,
  // M2 多账号池、余额、models.dev、视觉桥
  loadCredentialPools,
  addPoolAccount,
  removePoolAccount,
  resetPoolAccountStatus,
  queryProviderBalance,
  loadModelsDevCatalog,
  refreshModelsDevCatalog,
  computeCatalogSuggestions,
  sanitizeVisionBridgeConfig,
  // M3 IM 通道与 GitHub 工作台
  ChannelBridgeManager,
  loadChannelsConfig,
  saveChannelsConfig,
  GitHubWorkbenchService,
} as const;

export type {
  ChannelBridgeStatusView,
  ExternalCliHistoryCandidate,
  ExternalCliHistorySource,
  GitHubConfirmedWriteRequest,
  PrivacyRedactionConfig,
  VisionBridgeConfig,
};
