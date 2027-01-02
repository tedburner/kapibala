import type { AutomationTask } from '../cron/types.js';

/** 跨版本责任人引用；v0.2.2 正式启用 team 分支。 */
export type AssigneeRef =
  | { readonly kind: 'user' }
  | { readonly kind: 'agent'; readonly agentId: string }
  | { readonly kind: 'bot'; readonly botId: string }
  | { readonly kind: 'team'; readonly teamId: string };

/** Swarm 成员来源：表达用户选取的来源，派发时再解析为 §3.7 的不可变快照。 */
export type MemberSource =
  | { readonly kind: 'agent'; readonly agentId: string }
  | {
      readonly kind: 'bot';
      readonly botId: string;
      readonly profileRevision: number;
      readonly memoryRefIds?: readonly string[];
    };

/** 卡片执行方式：与责任人解耦，并承载 Swarm 成员来源挂载点。 */
export type ExecutionSpec =
  | { readonly kind: 'single'; readonly agentId?: string }
  | {
      readonly kind: 'swarm';
      readonly templateId?: string;
      readonly templateRevision?: number;
      readonly memberSources?: Readonly<Record<string, MemberSource>>;
    };

/** Bot 生命周期状态。 */
export type BotStatus = 'active' | 'paused' | 'archived';

/** Bot 允许保存的最高权限模式：自动化与外部触发路径严禁 FullAccess。 */
export type BotMaxMode = 'Plan' | 'Approval' | 'Auto';

/** Bot 预算配置：显式声明币种，避免写死 USD 与 CNY 内置模型报价冲突。 */
export interface BotDailyBudget {
  readonly amount: number;
  readonly currency: 'USD' | 'CNY';
  /** 遇到无报价或跨币种模型时的策略：默认 'block'（严格拦截），可选 'warn_only'。 */
  readonly onUnknownPrice: 'block' | 'warn_only';
}

/** 外部通道绑定契约：显式定义归属项目、粒度、模式与权限约束。 */
export interface BotChannelBinding {
  readonly bindingId: string;
  readonly channel: 'feishu' | 'slack';
  /** 私聊须匹配拥有者，群聊必须在 enabledChatIds 中。 */
  readonly chatId: string;
  /** 可选话题粒度；为空表示绑定整个 chatId（同 channel+chatId 在所有仍占用绑定的 Bot 间互斥唯一）。 */
  readonly threadId?: string;
  /** 该通道触发默认落点的已信任项目键（必须位于 bot.allowedProjectKeys 内）。 */
  readonly targetProjectKey: string;
  /** readonly_qa：仅只读问答（patrol_readonly 围栏）；task_trigger：允许拥有者触发任务（TriggerCap = Approval，强制本机审批）。 */
  readonly mode: 'readonly_qa' | 'task_trigger';
  /** 仅适用于拥有者私聊，默认空。项目授权仅限绑定目标的切片。 */
  readonly ownerMemoryScopes?: readonly ('bot_global' | 'project')[];
  /** 群聊中是否允许非 ownerUserId 触发只读问答；默认 false。非拥有者绝不可触发 task_trigger。 */
  readonly allowNonOwnerReadonly: boolean;
  /** 对外问答可披露的项目相对目录，缺省为空。 */
  readonly publicReadRoots?: readonly string[];
  readonly bindingRevision: number;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** 持久化的 Bot 身份配置（~/.kapibala/bots/<botId>/profile.json）。 */
export interface BotProfile {
  readonly schemaVersion: 1;
  readonly botId: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly status: BotStatus;
  readonly profileRevision: number;
  /** 记忆单调代次：每次写入/撤销/手工变更 MEMORY.md 时递增，新任务会话据此加载最新快照。 */
  readonly memoryEpoch: number;
  /** 可选绑定的自定义 Agent ID；启动时重新解析并校验摘要。 */
  readonly baseAgentId?: string;
  readonly baseAgentDigest?: string;
  /** 绑定经本机确认的技能，空集表示不加载技能。 */
  readonly skillIds: readonly string[];
  /** 系统职责说明（纯文本，与记忆分离存储于 SOUL.md，不存凭据）。 */
  readonly soulFile: 'SOUL.md';
  readonly modelProfileId?: string;
  readonly effort?: 'low' | 'medium' | 'high';
  /** 允许访问的已信任项目 projectKey 白名单；空数组表示仅限主会话沙箱，不可读写仓库。 */
  readonly allowedProjectKeys: readonly string[];
  /** 工具白名单/黑名单收紧配置，与父策略及项目策略逐轴求交。 */
  readonly allowedTools?: readonly string[];
  readonly deniedTools?: readonly string[];
  readonly maxMode: BotMaxMode;
  readonly dailyBudget?: BotDailyBudget;
  /** 唯一主会话引用（workspaceRoot 固定为 ~/.kapibala/bots/<botId>/home-workspace）。 */
  readonly homeSessionId?: string;
  /** 绑定的外部通道规则列表（Cron 绑定以 BotSchedule.botId 为单一事实源，不在 profile 重复存储）。 */
  readonly channelBindings: readonly BotChannelBinding[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archivedAt?: number;
}

/** Host 复用既有 AutomationTask 配置，专属文件中 botId 必填，用户开关与生命周期独立。 */
export interface BotSchedule extends AutomationTask {
  readonly botId: string;
  readonly patrolMode: boolean;
  readonly suspendedByBot: boolean;
  readonly revision: number;
}

/** 统一触发来源。 */
export type BotTriggerSource =
  | {
      readonly kind: 'manual';
      readonly surface: 'desktop' | 'cli';
      readonly actor: 'owner';
      readonly operationId: string;
      readonly action: 'home' | 'task' | 'patrol' | 'cron_test';
      readonly taskId?: string;
      readonly scheduleRevision?: number;
    }
  | {
      readonly kind: 'cron';
      readonly taskId: string;
      readonly scheduledFireTime: number;
      readonly runId: string;
      readonly readOnlyPatrol: boolean;
      readonly scheduleRevision?: number;
    }
  | {
      readonly kind: 'board';
      readonly boardId: string;
      readonly cardId: string;
      readonly dispatchId: string;
      readonly initiator: 'owner' | 'scheduler';
      readonly execution: ExecutionSpec;
    }
  | {
      readonly kind: 'channel';
      readonly bindingId: string;
      readonly channel: 'feishu' | 'slack';
      readonly chatId: string;
      readonly threadId?: string;
      readonly messageId: string;
      readonly replyToMessageId?: string; // 飞书回复目标与 threadId 分开保存
      readonly senderId: string;
      readonly eventAt: number;
      readonly bindingRevision: number;
      readonly senderType: 'human' | 'bot';
      readonly isDirectMessage: boolean;
    };

/** 归一化触发请求：全部入口经此信封过权与幂等去重。 */
export interface BotTriggerEnvelope {
  readonly triggerId: string;
  /**
   * 确定性幂等键（按来源固定派生公式，重试复用原操作或派发 ID，禁止每次重试重新生成）：
   * - cron:    `cron:${taskId}:${scheduledFireTime}`
   * - board:   `board:${cardId}:${dispatchId}`
   * - channel: `channel:${channel}:${chatId}:${messageId}`
   * - manual:  `manual:${operationId}`
   */
  readonly idempotencyKey: string;
  readonly botId: string;
  readonly targetProjectKey?: string; // 仅 home 可省略，其他来源必须解析为受信任的物理项目
  readonly source: BotTriggerSource;
  readonly prompt: string;
  readonly receivedAt: number;
}

/** 收件箱建议条目（~/.kapibala/bots/<botId>/inbox.json）。 */
export interface BotInboxItem {
  readonly itemId: string;
  readonly botId: string;
  readonly projectKey: string;
  /** 稳定问题身份键（如 `patrol:<taskId>:<stableIssueId>`），不含易变正文指纹。 */
  readonly sourceKey: string;
  /** 内容指纹（SHA-256 前 16 位）：用于区分内容是否实质变化，决定原地刷新、抑制提醒或标记 superseded。 */
  readonly contentDigest: string;
  readonly kind: 'patrol_suggestion' | 'needs_attention';
  readonly title: string;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly suggestedExecution?: ExecutionSpec;
  readonly status: 'pending' | 'accepted' | 'dismissed' | 'superseded';
  /** 采纳建卡后回写关联的 BoardCard ID，防止二次建卡。 */
  readonly linkedCardId?: string;
  readonly observationCount: number;
  readonly sourceRunId?: string;
  /** 来源会话当前分支的叶节点 ID（live tip），防止压缩或分叉后指向失效起点。 */
  readonly sourceSessionId?: string;
  readonly sourceLeafRecordId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** 记忆收件箱仅存外键，展示和计数从提议实时派生，不能经建卡接口消费。 */
export type BotInboxEntry =
  | BotInboxItem
  | { readonly kind: 'memory_proposal'; readonly proposalId: string };

/** 记忆写回提议（proposals.json 为唯一状态源）。 */
export interface BotMemoryProposal {
  readonly proposalId: string;
  readonly botId: string;
  readonly scope: 'bot_global' | { readonly kind: 'project'; readonly projectKey: string };
  readonly sourceSessionId: string;
  readonly sourceTriggerId: string;
  readonly targetFile: string; // 全局仅 MEMORY.md，项目另允许单层主题文件
  readonly baseDigest: string | null; // 建议所依据的文件版本，null 表示尚不存在
  readonly proposedMarkdown: string;
  readonly rationale: string;
  /** 仅由宿主在入库前强制经 assertMemoryContentSafe 计算，绝不接受模型入参。 */
  readonly redactionChecked: boolean;
  readonly status: 'pending' | 'applied' | 'rejected' | 'reverted';
  /** 写回后的目标文件摘要与写回前备份引用，用于 LIFO 撤销校验。 */
  readonly appliedDigest?: string;
  readonly undoBackupRef?: string;
  readonly createdAt: number;
  readonly resolvedAt?: number;
}
