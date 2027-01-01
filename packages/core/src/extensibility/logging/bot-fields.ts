/** 长期助手审计仅允许匿名标识、策略结论与计量字段，排除输入、记忆和通道正文。 */
export const BOT_LOG_FIELDS = {
  'host.bots': [
    'botId',
    'profileRevision',
    'memoryEpoch',
    'decision',
    'reasonCode',
    'amount',
    'currency',
    'durationMs',
  ],
  'host.bots.trigger': [
    'botId',
    'triggerId',
    'profileRevision',
    'sourceKind',
    'decision',
    'reasonCode',
    'durationMs',
  ],
} as const;
