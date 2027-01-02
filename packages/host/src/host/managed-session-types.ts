import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgentRuntime,
  type AgentSession,
  type ApprovalChannel,
  type CreateBranchWithSummaryOptions,
  type EventLogger,
  type ImageBlock,
  KapibalaError,
  type LogProcess,
  type ManagedSession,
  type PreparedTaskResult,
  type PrimaryModelRole,
  type QuestionHandler,
  type ScopedPermissionRuleEntry,
  SessionBusyError,
  type SessionEvent,
  SessionManager,
  type SessionMode,
  SessionReferenceReader,
  type SessionWorktreeBinding,
  WatchInbox,
  type WorkspaceLeaseCoordinator,
  builtinTools,
  defaultUserInstructionFiles,
  formatCurrencyLedger,
  sanitizeSessionTitle,
} from '@kiturone/kapibala';
import {
  McpOAuthCredentialStore,
  type McpPluginInstance,
  createMcpPlugin,
} from '@kiturone/kapibala-mcp';
import { toWireErrorCode } from '../protocol/index.js';
import type { BotSessionBinding } from './bots/binding.js';
import {
  type CapturePreTurnResult,
  CheckpointError,
  type CheckpointService,
  type RestoreCheckpointResult,
} from './checkpoint/index.js';
import { ContextInspector } from './context/index.js';
import { listDelegationSessions, readDelegationRequestEntries } from './delegations.js';
import { buildSessionEvidence } from './evidence.js';
import { createForkSkillLauncher } from './fork-skill-launcher.js';
import { publicHistory, resolveLocalTurnMeta } from './managed-history.js';
import { resolveCliMcpOptions } from './mcp.js';
import type { BlobStore } from './media/index.js';
import { ProjectMemoryStore } from './memory/store.js';
import {
  CliModelBindings,
  ROUTABLE_MODEL_ROLES,
  collectConfiguredSecrets,
} from './model-bindings.js';
import type { HostObservabilityHub } from './observability.js';
import { StreamingRedactor, redactText, sanitizeDisplayText } from './redaction.js';
import { McpServerApprovalStore, createApprovedStartAuthorizer } from './resource/mcp-approval.js';
import { PermissionsConfigService } from './resource/permissions-config.js';
import {
  type TurnModelBinding,
  handoffPrepareFrom,
  readTurnModelBinding,
  withTurnModelBinding,
} from './run-options.js';
import {
  applyManagedSessionSettings,
  attachManagedSessionCapabilities,
} from './session-capabilities.js';
import { readPersistedSessionRecords } from './session-records.js';
import { BUILTIN_PROFILES, type UserSettings, isProjectTrusted, loadSettings } from './settings.js';
import { getCliSkillOptions, hasProjectSkills } from './skills.js';
import { createCliSubagentResumer, createCliSubagentRunner } from './subagent-runner.js';

import type {
  PresentationEvent,
  PresentationState,
  ViewCheckpointItem,
  ViewContextInspection,
  ViewDiffSummary,
  ViewEvidence,
  ViewFileDiff,
  ViewPermissionRulesSnapshot,
  ViewTurnMeta,
  ViewWorktreeSummary,
} from '../view-model/index.js';
import type { StatusFacts } from '../view-model/status.js';
import { buildTodoState, projectHistory } from './history-projection.js';
import { type ManagedInspection, projectInspection } from './inspection.js';
import { PresentationStore } from './presentation-store.js';
import { createArtifactPolicy } from './preview-policy.js';
import { createRedactedSnapshotReader, redactPresentationChange } from './public-projection.js';
import { type ReferenceSelection, readReferenceBlocks } from './reference-blocks.js';
import { SessionPresentation, presentationScope } from './session-presentation.js';
import { projectStatusFacts } from './status-facts.js';
import { SessionApprovalHub } from './subagent-approval.js';
import { TaskObservation } from './task-observation.js';
import { WatchService, type WatchView } from './watch/service.js';
import { createWatchTools } from './watch/tools.js';
import {
  type ExecutionRootCoordinator,
  type ExecutionRunHandle,
  WorktreeError,
  type WorktreeService,
  verifyManagedWorktreeLink,
} from './worktree/index.js';

/** 只读加载工作区生效的凭证供标题等非会话出口脱敏；配置不可读时退化为空集。 */

export function loadCredentialSecrets(workspaceRoot: string, homeDir?: string): string[] {
  try {
    return collectConfiguredSecrets(
      loadSettings({ cwd: workspaceRoot, homeDir }).settings,
      homeDir,
    );
  } catch {
    return [];
  }
}

/** Node 宿主显式身份；不改变进程 cwd/HOME，不替调用方提升工作区根。 */
export interface ManagedSessionOptions {
  boardScheduler?: import('./boards/index.js').BoardScheduler;
  planOrigin?: ConstructorParameters<typeof AgentSession>[0]['planOrigin'];
  workspaceRoot: string;
  /** 项目归属物理根（决定会话存储桶、信任根与跨会话引用桶）；缺省同 `workspaceRoot`。 */
  projectRoot?: string;
  /** 新建会话绑定的受管 Git Worktree 元数据；打开既有会话时优先读取已持久化的 `header.worktree`。 */
  worktree?: SessionWorktreeBinding;
  /** 宿主级 Shadow Git 检查点服务；注入后在每轮对话首尾自动采样并支持 `regenerate` 原子还原文件。 */
  checkpoints?: CheckpointService;
  /** 宿主级受管 Git Worktree 服务；注入后解锁 `spawn_agent(isolation: 'worktree')` 与工作树回链验真。 */
  worktrees?: WorktreeService;
  /** 可选外部代理服务惰性解析器；与 `worktrees` 同时就位时自动向本地会话注册 `delegate_external`。 */
  getExternal?: () => import('./external/service.js').ExternalSessionService | undefined;
  /** 横跨本地与外部代理会话的物理执行根互斥与移除门闩协调器；缺省复用 `worktrees?.coordinator`。 */
  executionCoordinator?: ExecutionRootCoordinator;
  /** 宿主共享的可观测性中枢；注入后本会话的 Core、Watch、MCP 与子代理统一复用同一实例与 `process` 标签。 */
  observability?: HostObservabilityHub;
  /** 可选共享内容寻址图片库；缺省按 `homeDirectory` 自动构造并接入 `core.media` 日志。 */
  blobStore?: BlobStore;
  /** 可选 OAuth 凭据编解码器（供自定义宿主注入加密层）；内置桌面端与 CLI 默认不传入，统一使用明文文件存储。 */
  mcpOAuthCodec?: import('@kiturone/kapibala-mcp').SafeStorageCodec;
  /** 未显式注入 `observability` 时创建默认中枢所用的宿主进程角色（默认 `'cli'`）。 */
  process?: LogProcess;
  homeDirectory: string;
  conversationId?: string;
  /** 新会话的临时默认模型；仅影响此会话，不写回用户配置。 */
  initialProfileId?: string;
  approvalChannel: ApprovalChannel;
  /** 可选结构化交互提问通道；缺省时 `ask_question` 立即回退非交互语义，后台子代理默认不传。 */
  questionHandler?: QuestionHandler;
  leaseCoordinator: WorkspaceLeaseCoordinator;
  /** 未传时保持 SDK 读取行为；桌面调用方应显式设置读取预算。 */
  maxReadBytes?: number;
  /**
   * 监视终态回调：桌面等宿主用它发系统通知或状态增量。
   * 通知正文已由 `WatchInbox` 落盘，这里的载荷只含展示所需事实，不含文件内容。
   */
  onWatchEvent?(notification: import('@kiturone/kapibala').WatchNotification): void;
  /** 宿主外层忙碌门（如桌面在途 RunReceipt 或本地协议 active run）；缺省仅检查会话自身。 */
  isHostIdle?(): boolean;
  /**
   * 宿主接管监视自动续跑：桌面与本地协议宿主借此把续跑纳入各自的运行收据、事件推送、
   * 审批路由与取消管线；缺省直接走受管会话内部的 `run(input, signal)`。
   */
  onAutoResume?(input: string, signal: AbortSignal): Promise<void>;
  /** 宿主强制拒绝的工具名列表（如自动化禁止自繁殖），自动注入会话及子代理权限规则。 */
  forcedDenyTools?: readonly string[];
  /** 在能力装配前关闭执行类扩展，由内核对后台只读任务进行二次校验。 */
  nonInteractiveReadOnly?: boolean;
}

/** 本次会话选择；仅空闲时应用，不持久化全局默认或自动提升权限。 */
export interface ManagedSessionConfiguration {
  profileId?: string;
  role?: PrimaryModelRole;
  mode?: SessionMode;
}

/**
 * 公共受管会话：快照与事件投影脱敏，wire 适配不得传输任何原始句柄。
 * `session` 是唯一的例外面——仅供同进程宿主构造命令上下文；跨进程只允许
 * 传递 snapshot/事件投影，`runSkill` 与 `run` 共用同一收据管线。
 */
export interface ManagedHostSession {
  readonly conversationId: string;
  /**
   * 同进程宿主（桌面命令适配器等）所需的会话对象。
   * 仅供宿主侧在进程内构造命令上下文使用；不得跨进程传输或序列化。
   */
  readonly session: AgentSession;
  /** 完整驱动一次运行；并发请求拒绝，外部中止也等待工具事务收口。 */
  run(
    input: string,
    signal?: AbortSignal,
    options?: {
      readonly regenerate?: boolean;
      /** `regenerate: true` 时是否同步还原目标轮次及之后的归因磁盘文件；冲突时在分支回退前以 `CHECKPOINT_RESTORE_CONFLICT` 中止。 */
      readonly restoreFiles?: boolean;
      /** `restoreFiles: true` 时是否强制覆盖事后手动修改冲突文件（仍先生成 `pre-restore` 快照）。 */
      readonly forceRestore?: boolean;
      /** 可选目标历史用户消息 ID；传入时按该轮次身份回退历史并对齐其检查点水位，缺省为最后一轮。 */
      readonly targetMessageId?: string;
      /** 在完成执行根写租约获取与可选检查点还原后、启动模型流前触发；用于宿主同步暴露前置冲突。 */
      readonly onBeforeModelStart?: () => void;
      /** 跨代理或跨会话接力上下文：以 `promptSource` 受控块注入请求，不在用户气泡平铺历史原文。 */
      readonly handoff?: { readonly fromTitle: string; readonly context: string };
      /** 可选覆盖本轮模型断流自动回滚重试开关（默认开启 `true`）。 */
      readonly allowMidStreamRetry?: boolean;
      /** 本轮附带的已入库图片块列表（单条消息上限 5 张）。 */
      readonly attachments?: readonly ImageBlock[];
    },
  ): Promise<void>;
  /**
   * 显式技能直发：与 run 共用同一投影、审批与工具事务管线，事件流语义一致。
   * task 为空或技能名非法时由底层 Session 以 SKILL_INVALID_INPUT 拒绝。
   */
  runSkill(skillName: string, task: string, signal?: AbortSignal): Promise<void>;
  /**
   * 带跨会话引用的运行：在运行锁内读取并冻结引用快照，装配成消息级溯源块。
   *
   * 边界：
   * - 调用方只传身份（`ReferenceSelection`），正文一律由宿主读取，不接受外部上传正文；
   * - 任一条引用读取失败、跨桶、已归档或合计超预算时抛稳定错误码并零追加；
   * - 引用块与普通正文共享同一条任务预算预检，不额外熔断。
   */
  runWithReferences(
    input: string,
    references: readonly ReferenceSelection[],
    signal?: AbortSignal,
    attachments?: readonly ImageBlock[],
  ): Promise<void>;
  /** 中止当前父子任务并等待清理；不因退订展示而自动触发。 */
  cancel(): Promise<void>;
  /** 返回当前会话生效的三级权限规则聚合快照（全局、项目、会话内存与项目摘要确认状态）。 */
  listPermissions?(): ViewPermissionRulesSnapshot;
  /** 在指定作用域（`session` / `project` / `global`）新增或更新单条结构化权限规则。 */
  upsertPermission?(
    scope: 'session' | 'project' | 'global',
    rule: Omit<import('@kiturone/kapibala').PermissionRuleEntry, 'id'> & { id?: string },
  ): Promise<ViewPermissionRulesSnapshot>;
  /** 从指定作用域移除单条结构化权限规则。 */
  removePermission?(
    scope: 'session' | 'project' | 'global',
    ruleId: string,
  ): Promise<ViewPermissionRulesSnapshot>;
  /** 显式批准当前项目 `.kapibala/permissions.json` 的 SHA-256 摘要，使项目规则生效。 */
  approveProjectPermissions?(expectedSha256?: string): Promise<ViewPermissionRulesSnapshot>;
  /** 清理失败保留写锁，可重试；成功后禁止再运行或配置。 */
  dispose(): Promise<void>;
  /** 清理中的句柄仍忙碌，只有终态且清理结束才能复用。 */
  isBusy(): boolean;
  /** 只更新空闲会话，保持全局设置不变；失效 Profile 明确拒绝。 */
  configure(configuration: ManagedSessionConfiguration): Promise<void>;
  /** 就地重命名：追加 title 控制记录，运行中也可改，不打断当前任务。 */
  rename(title: string): Promise<void>;
  /** 就地切换置顶：追加 pin_state 控制记录，只影响列表次序，不改活动时间。 */
  setPinned(pinned: boolean): Promise<void>;
  /**
   * 在当前活动分支或指定记录切点分叉并生成附带背景摘要的新分支，随后原子同步展示投影与监视/任务范围。
   *
   * 前置约束与失败边界：
   * - 仅允许在会话空闲时调用（在途运行或正在关闭时以 `SESSION_BUSY` / `SESSION_CLOSED` 拒绝）；
   * - 底层存储不支持分支或只读时以 `BRANCH_UNAVAILABLE` 拒绝，切点处于半事务时拒绝且不改动原分支。
   */
  createBranchWithSummary(
    branchId: string,
    options?: CreateBranchWithSummaryOptions,
  ): Promise<{ branchId: string; summary: string }>;
  /**
   * 从当前已打开父会话的内存运行时中摘除已删除委派子会话的请求幂等索引，
   * 防止用户手动清理子会话后同一 `requestId` 仍命中已不存在的会话文件。
   */
  forgetDelegation(sessionId: string): void;
  /** 返回脱敏后的公共展示快照，不提供原始历史或资源句柄。 */
  snapshot(): PresentationState;
  /** 交付已接受的有序展示事件；退订不取消执行。 */
  subscribeEvents(listener: (event: PresentationEvent) => void): () => void;
  /** 当前生效选择的白名单事实，不含 Profile 对象、端点或凭证。 */
  configuration(): { profileId: string; role: PrimaryModelRole; mode: SessionMode };
  /** 仅读取当前状态；缺失的 Provider usage 不以默认零补齐。 */
  status(): StatusFacts;
  /** 只读取已知状态，不启动探测或收集；诊断与任务摘要有界脱敏。 */
  inspection(): ManagedInspection;
  /** 观察变更不依赖页面正文订阅，退订不影响执行。 */
  subscribeInspection(listener: () => void): () => void;
  /**
   * 会话看板只读聚合：变更行数 / 引用 / MCP / 委派四分区。
   * 从当前 canonical 历史实时重算，不落新记录；委派列表需要读取项目桶元数据，因此为异步。
   */
  evidence(): Promise<ViewEvidence>;
  /**
   * 按需上下文探针：返回 8 维 Token 构成、工具定义 Schema 排序清单、耗时拆解、趋势时间线、构成浏览器与编队账本。
   */
  inspectContext(): Promise<ViewContextInspection>;
  /** 当前会话的监视视图（只读）；缺省没有监视时返回空数组。 */
  watches(): WatchView[];
  /** 取消一条仍在监视中的条目；终态条目明确拒绝而不是静默成功。 */
  cancelWatch(watchId: string): Promise<void>;
  /** 监视状态变化订阅；用于刷新徽标，退订不影响触发源。 */
  subscribeWatches(listener: () => void): () => void;
  /** 返回当前会话已记录的轮次级检查点列表（未注入检查点服务或不可用时返回空数组）。 */
  checkpoints(): Promise<ViewCheckpointItem[]>;
  /** 查询当前会话单轮或跨轮归因聚合文件 Diff 明细。 */
  checkpointDiff(options?: {
    readonly ordinal?: number;
    readonly fromOrdinal?: number;
    readonly toOrdinal?: number;
    readonly includeLiveWorktree?: boolean;
  }): Promise<{
    readonly available: boolean;
    readonly files: readonly ViewFileDiff[];
    readonly additions: number;
    readonly deletions: number;
    readonly truncated: boolean;
  }>;
  /** 在会话空闲且无执行门闩时按归因路径回滚磁盘文件至 `targetOrdinal` 结束态。 */
  restoreCheckpoint(targetOrdinal: number, force?: boolean): Promise<RestoreCheckpointResult>;
  /** 返回当前会话绑定的受管 Git Worktree 只读摘要（运行于主工作区时为 `undefined`）。 */
  worktree(): ViewWorktreeSummary | undefined;
  /**
   * 当会话绑定的工作树目录已缺失并处于只读历史模式时，持久化重新绑定执行根（主工作区或新的已验真受管工作树）；
   * 调用方须在重绑定后重新打开会话，使新 `AgentSession`、工具与沙箱彻底对齐到新执行根。
   */
  rebindExecutionRoot?(
    target:
      | { readonly mode: 'project_root' }
      | { readonly mode: 'worktree'; readonly worktree: SessionWorktreeBinding },
  ): Promise<void>;
}

/** 只在调用时装配资源；导入不探测环境、不读终端、不启动 Agent 或工具进程。 */

export class ManagedHostError extends Error {
  constructor(
    readonly code: string,
    cause?: unknown,
  ) {
    super(code, { cause });
  }
}

/** 本地 wire 适配器专用资源；/host 公共入口仅导出上面的窄门面。 */
/**
 * 项目级 MCP 声明可能位于 `.kapibala/mcp.json` 或 v0.1.8 新增的 `.agents/mcp.json`。
 * 未信任项目的两类声明都会被排除，因此信任引导必须对称覆盖，避免静默忽略。
 */
export function hasProjectMcpConfig(projectRoot: string): boolean {
  return (
    fs.existsSync(path.join(projectRoot, '.kapibala', 'mcp.json')) ||
    fs.existsSync(path.join(projectRoot, '.agents', 'mcp.json'))
  );
}
