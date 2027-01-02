import type { BotDailyBudget, BotMaxMode } from '../bots/types.js';

/** 团队生命周期状态。 */
export type TeamStatus = 'active' | 'paused' | 'archived';

/** 群聊未 @ 时的默认发言调度模式（A: lead_only 默认，B: triage 可选）。 */
export type TeamChatDispatchMode = 'lead_only' | 'triage';

/** 吸收自 Legion 的协作阵型策略。 */
export type TeamFormationStrategy = 'parallel' | 'relay' | 'compete' | 'staged_review';

/** 团队成员引用：固定 Bot 或临时 Agent 角色。 */
export type TeamMemberRef =
  | {
      readonly memberKey: string;
      readonly handle: string;
      readonly kind: 'bot';
      readonly botId: string;
      readonly roleTitle: string;
      readonly maxMode?: BotMaxMode;
    }
  | {
      readonly memberKey: string;
      readonly handle: string;
      readonly kind: 'agent';
      readonly agentId: string;
      readonly roleTitle: string;
      readonly modelProfileId?: string;
    };

/** 群聊护栏配置。 */
export interface TeamChatLimits {
  readonly maxHandoffDepth: number;
  readonly hardLoopCap: number;
  readonly maxTriageResponders: number;
}

/** 持久化的团队配置（~/.kapibala/teams/<teamId>/profile.json）。 */
export interface TeamProfile {
  readonly schemaVersion: 1;
  readonly teamId: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly status: TeamStatus;
  readonly revision: number;
  readonly memoryEpoch: number;
  readonly leadMemberKey: string;
  readonly members: readonly TeamMemberRef[];
  readonly retiredMemberKeys: readonly string[];
  readonly allowedProjectKeys: readonly string[];
  readonly defaultFormation: TeamFormationStrategy;
  readonly defaultChatDispatchMode: TeamChatDispatchMode;
  readonly triageModelProfileId?: string;
  readonly chatLimits: TeamChatLimits;
  readonly dailyBudget?: BotDailyBudget;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archivedAt?: number;
}

/** 持久群聊房间元数据（meta.json）。 */
export interface TeamThread {
  readonly schemaVersion: 1;
  readonly threadId: string;
  readonly teamId: string;
  readonly title: string;
  readonly projectKey?: string;
  readonly dispatchMode?: TeamChatDispatchMode;
  readonly stateRevision: number;
  readonly stoppedThroughSequence: number;
  readonly memberContiguousSeenSeq: Readonly<Record<string, number>>;
  readonly lastSeq: number;
  readonly archived: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** 群聊消息行（messages.jsonl）。 */
export interface TeamMessage {
  readonly messageId: string;
  readonly threadId: string;
  readonly teamId: string;
  readonly seq: number;
  readonly kind: 'human' | 'bot' | 'system' | 'swarm_summary' | 'board_link';
  readonly rootRequestId: string;
  readonly rootSequence: number;
  readonly senderKey: string;
  readonly senderBotId?: string;
  readonly senderName: string;
  readonly mentionMemberKeys: readonly string[];
  readonly quoteMessageIds?: readonly string[];
  readonly handoffDepth: number;
  readonly body: string;
  readonly summaryDeliveryKey?: string;
  readonly linkedRunId?: string;
  readonly linkedCardId?: string;
  readonly createdAt: number;
}

/** 单个群聊唤醒回合的持久化记录（turns.jsonl）。 */
export interface TeamChatTurnRecord {
  readonly turnId: string;
  readonly threadId: string;
  readonly teamId: string;
  readonly rootRequestId: string;
  readonly rootSequence: number;
  readonly sourceMessageId: string;
  readonly memberKey: string;
  readonly botId?: string;
  readonly triggerKind: 'mention' | 'all' | 'lead_default' | 'triage' | 'handoff' | 'retry';
  readonly handoffDepth: number;
  readonly teamRevision: number;
  readonly routeGeneration?: number;
  readonly status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  readonly outputMessageId?: string;
  readonly reasonCode?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** 群聊冻结上下文快照（~/.kapibala/teams/<teamId>/snapshots/<snapshotId>.json）。 */
export interface TeamThreadContextSnapshot {
  readonly schemaVersion: 1;
  readonly snapshotId: string;
  readonly teamId: string;
  readonly threadId: string;
  readonly projectKey: string;
  readonly teamRevision: number;
  readonly messageIds: readonly string[];
  readonly contentDigest: string;
  readonly excerpt: string;
  readonly createdAt: number;
}

/** 团队共享知识写回提议（proposals.json）。 */
export interface TeamMemoryProposal {
  readonly proposalId: string;
  readonly teamId: string;
  readonly scope: 'team_global' | { readonly kind: 'project'; readonly projectKey: string };
  /** 来源房间绑定的项目键（由宿主强制记录，模型不可伪造）。 */
  readonly originProjectKey?: string;
  readonly sourceThreadId: string;
  readonly sourceTurnId: string;
  readonly proposerMemberKey: string;
  readonly targetFile: string;
  readonly baseDigest: string | null;
  readonly proposedMarkdown: string;
  readonly rationale: string;
  readonly redactionChecked: boolean;
  readonly status: 'pending' | 'applied' | 'rejected' | 'reverted';
  readonly appliedDigest?: string;
  readonly undoBackupRef?: string;
  readonly sequence?: number;
  readonly createdAt: number;
  readonly resolvedAt?: number;
}

/** 联合预算单次物理尝试状态。 */
export type JointBudgetAttemptState = 'reserved' | 'sent' | 'settled' | 'released' | 'unknown';

/** 联合预算单次物理尝试记录。 */
export interface JointBudgetAttemptRecord {
  readonly attemptRequestId: string;
  readonly upperMicros: number;
  readonly actualMicros?: number;
  readonly state: JointBudgetAttemptState;
  readonly timezoneOffset: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** 团队级增量事件信封。 */
export interface TeamChangedEvent {
  readonly teamId: string;
  readonly threadId?: string;
  readonly projectKey?: string;
  readonly stateRevision: number;
  readonly eventSeq: number;
  readonly kind:
    | 'team_updated'
    | 'member_revoked'
    | 'thread_updated'
    | 'message_appended'
    | 'turn_updated'
    | 'memory_changed';
  readonly objectId?: string;
  readonly at: number;
}
