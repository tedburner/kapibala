/** 后台任务与身份操作分域，审计仅记录宿主生成的标识和枚举，不允许带入用户正文。 */
export const BOT_LOG_MANIFEST = {
  bot_submit_patrol_suggestion: {
    kind: 'tool',
    domain: 'host.bots',
    auditEvents: ['bot.inbox_changed'],
    description: '提交巡检建议',
  },
  bot_propose_memory: {
    kind: 'tool',
    domain: 'host.bots',
    auditEvents: ['bot.memory_changed'],
    description: '提交记忆提议',
  },
  bots: {
    kind: 'subsystem',
    domain: 'host.bots',
    auditEvents: [
      'bot.profile_changed',
      'bot.lease_changed',
      'bot.memory_changed',
      'bot.inbox_changed',
      'bot.budget_changed',
      'bot.trigger_decided',
    ],
    description: '长期助手身份、记忆、收件箱、费用与运行租约',
  },
} as const;
