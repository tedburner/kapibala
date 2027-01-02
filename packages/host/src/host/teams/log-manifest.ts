/** 固定团队与多 Bot 群聊审计清单；仅允许匿名或摘要化标识，严禁记录群聊正文、记忆正文或路径。 */
export const TEAM_LOG_MANIFEST = {
  team_propose_memory: {
    kind: 'tool',
    domain: 'host.teams',
    auditEvents: ['team.memory_changed'],
    description: '提议写入团队共享知识',
  },
  team_suggest_handoff: {
    kind: 'tool',
    domain: 'host.teams.chat',
    auditEvents: ['team.chat_posted'],
    description: '建议从群聊发起蜂群或看板任务',
  },
  teams: {
    kind: 'subsystem',
    domain: 'host.teams',
    auditEvents: [
      'team.profile_changed',
      'team.member_revoked',
      'team.memory_changed',
      'team.budget_changed',
      'team.chat_posted',
      'team.chat_routed',
      'team.chat_stopped',
      'team.chat_retried',
    ],
    description: '固定团队身份、成员撤权、多 Bot 群聊调度、共享知识与三层联合预算',
  },
} as const;
