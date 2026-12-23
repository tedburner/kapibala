export {
  FeishuBridgeClient,
  decodeFeishuProtoFrame,
  encodeFeishuProtoFrame,
  normalizeFeishuMessageEvent,
  type FeishuBridgeConfig,
  type FeishuProtoFrame,
} from './feishu.js';
export {
  CHANNELS_CONFIG_FILE,
  ChannelBridgeManager,
  getChannelsConfigPath,
  loadChannelsConfig,
  saveChannelsConfig,
  type ChannelBridgeStatusView,
  type ChannelsConfigFile,
  type PersistedFeishuChannelConfig,
  type PersistedSlackChannelConfig,
} from './manager.js';
export {
  ChannelSessionRouter,
  type ChannelBatchExecutor,
} from './session-router.js';
export {
  SlackSocketBridgeClient,
  normalizeSlackEventEnvelope,
  type SlackSocketConfig,
} from './slack.js';
export {
  MAX_CHANNEL_RECONNECT_DELAY_MS,
  MAX_CONSECUTIVE_BOT_MESSAGES,
  type ChannelIncomingMessage,
  type ChannelIntakeDecision,
  type ChannelKind,
  type ChannelRouterConfig,
} from './types.js';
