import type { ApprovalChoice, ApprovalRequest, QuestionResolution } from '@kiturone/kapibala';
import type {
  BlobStore,
  HostObservabilityHub,
  ManagedHostSession,
} from '@kiturone/kapibala-host/host';
import type {
  CheckpointService,
  ExecutionRootCoordinator,
  ExternalSessionService,
  TurnModelBinding,
  WorktreeService,
} from '@kiturone/kapibala-host/internal';
import type { PresentationEvent } from '@kiturone/kapibala-host/view-model';
import type {
  DesktopReferenceSelection,
  Notification,
  RunReceipt,
} from '../../shared/contracts.js';
import type { Inspection } from '../../shared/observations.js';
import type { Lane } from '../../shared/wire-peer.js';
import type { LatestSnapshot } from '../latest-snapshot.js';
import type { SettingsService } from '../settings-service.js';
import type { TerminalService } from '../terminal-service.js';
import type { Workspaces } from '../workspaces.js';

/**
 * 会话内核用到的宿主服务与出口。
 * 设计取舍：内核只拿服务引用与通知函数，不反向引用 DesktopHost，远程处理器因此可以与本地处理器共用同一内核。
 */
export interface SessionKernelHost {
  readonly projectTools?: import('../project-tools.js').ProjectTools;
  readonly timeline?: import('../../daemon/timeline/source.js').TimelineSource;
  readonly workspaces: Workspaces;
  readonly settings: SettingsService;
  readonly terminals: TerminalService;
  readonly checkpoints: CheckpointService;
  readonly worktrees: WorktreeService;
  readonly external: ExternalSessionService;
  readonly executionCoordinator: ExecutionRootCoordinator;
  readonly observability: HostObservabilityHub;
  readonly blobStore: BlobStore;
  notify(event: Notification, lane?: Lane): Promise<void>;
}

/** 会话在宿主内的定位键；`sessionId` 是本进程生成的槽位 ID，与落盘的 conversationId 不是一回事。 */
export type Scope = { workspaceId: string; sessionId: string };

/**
 * 本地渲染层的展示订阅。
 * 前置约束：一个 Slot 同时只保留一个本地视图，新订阅替换旧订阅。
 * 失败边界：`valid` 置假后不再接收事件，页面必须换新订阅重同步，旧身份不得复用，避免迟到分块覆盖新快照。
 */
export interface View {
  id: string;
  unsubscribe(): void;
  snapshotId: string;
  sequence: number;
  posted: boolean;
  valid: boolean;
  installed: boolean;
  buffer: PresentationEvent[];
  bytes: number;
}

/**
 * 一个已打开会话在宿主内的全部持有物：托管句柄、运行收据、展示订阅与各类观察流。
 * 设计取舍：收据与取消句柄挂在槽位上而不是单独登记，保证 `run.cancel`、断连清理与运行收口读到同一份状态。
 */
export interface Slot {
  scope: Scope;
  handle: ManagedHostSession;
  run?: RunReceipt;
  /** 仅当前 Watch 续跑属于无人值守，槽位复用时按运行 ID 隔离。 */
  watchRunId?: string;
  remoteRunId?: string;
  running?: Promise<void>;
  cancellation?: Promise<void>;
  closing?: Promise<void>;
  view?: View;
  redact: (text: string) => string;
  inspectionRevision: number;
  inspectionScheduled?: boolean;
  inspectionStream?: LatestSnapshot<Inspection>;
  stopTimeline?: () => void;
  stopInspection?: () => void;
  /** 监视状态订阅；用于把徽标数量并入运行快照。 */
  stopWatches?: () => void;
  cleanupFailed?: boolean;
  /** 远程独占：由远程发送按需打开且尚无本地持有；满足空闲条件时按计时回收。 */
  remoteOnly?: true;
  /** 远程独占会话的空闲回收计时；本地接管、出现活动或关闭时清除。 */
  reclaim?: ReturnType<typeof setTimeout>;
}

/** 会话来源：本地窗口与命令路径，或远程发送按需打开。远程独占会话可被本地原子接管。 */
export type SessionOrigin = 'local' | 'remote';

/** 新建会话可选占用的独立 Worktree 请求。 */
export interface SessionWorktreeRequest {
  readonly enabled?: boolean;
  readonly branch?: string;
  readonly baseRef?: string;
}

/** 打开或复用会话后交给调用方的描述；不含句柄，需要槽位的调用方另行经准入取得。 */
export interface OpenedSession {
  workspaceId: string;
  sessionId: string;
  conversationId: string;
  configuration: ReturnType<ManagedHostSession['configuration']>;
  worktree?: ReturnType<ManagedHostSession['worktree']>;
}

/** 远程独占会话连续空闲多久后回收；纯观察订阅不延长寿命。 */
export const REMOTE_SLOT_IDLE_MS = 60_000;

/** 待结算的一次审批；结算入口只有一个，首个到达的回复生效。 */
export interface PendingApproval {
  /** 主机生成的审批 ID；远程投影据此匹配自己的订阅与授权。 */
  approvalId: string;
  slot: Slot;
  runId: string;
  sessionAllowed: boolean;
  projectRuleAllowed: boolean;
  /** 宿主下发的统一截止时间；本地与远程多端共用，重新附着或断线都不续期。 */
  expiresAt: number;
  /** reason 必须随裁决一并上报：超时自动拒绝与用户主动拒绝在渲染层需要不同的解释文案。 */
  finish(choice: ApprovalChoice, reason: 'resolved' | 'timeout' | 'aborted'): void;
}

/** 待回答的一次结构化提问；与审批分表存放，避免两种结算互相占用对方的键。 */
export interface PendingQuestionEntry {
  slot: Slot;
  runId: string;
  finish(resolution: QuestionResolution, reason: 'resolved' | 'aborted'): void;
}

/** 斜杠命令发起的一次对话框交互（question/select/secret）；超时或会话关闭时以 `undefined` 结束。 */
export interface PendingInteraction {
  sessionId: string;
  workspaceId?: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: string | undefined) => void;
}

/**
 * 发送幂等记录：只保存请求摘要与运行收据，不持有 Slot。
 * 设计取舍：回收 Slot 不触发回执淘汰，这样同一操作在会话被回收后重放仍能被识别而不是被当作新发送。
 */
export interface OperationEntry {
  remote: boolean;
  digest: string;
  receipt: RunReceipt;
  pending?: Promise<RunReceipt>;
}

/** `approval.reply` 结算所需的身份三元组；运行 ID 不匹配即视为审批已过期。 */
export interface ApprovalSettlement {
  approvalId: string;
  runId: string;
  choice: ApprovalChoice;
}

/** 运行启动请求的全部可选输入；缺省项一律不进入请求摘要，保证等价重放得到同一 digest。 */
export interface StartRequest {
  workspaceId: string;
  sessionId: string;
  operationId: string;
  input: string;
  /** 重试：托管层在持有写租约后按目标轮次身份对齐检查点并回退重跑。 */
  regenerate?: boolean;
  restoreFiles?: boolean;
  force?: boolean;
  /** 可选目标历史用户消息 ID；缺省重试最后一轮。 */
  targetMessageId?: string;
  /** 跨代理接力上下文。 */
  handoff?: { readonly fromTitle: string; readonly context: string };
  /** 跨会话与跨项目文件引用身份选择。 */
  references?: readonly DesktopReferenceSelection[];
  /**
   * 单轮主任务绑定；仅进程内设置（远程发送在准入锁内解析目录后填入），不经本地 wire 传输。
   * 设计取舍：不参与请求摘要——摘要只取模型 ID，Provider 实例与凭据不得进入任何持久或日志路径。
   */
  turnModelBinding?: TurnModelBinding;
  /** 已入库的多模态图片附件列表（单条消息上限 5 张）。 */
  attachments?: readonly {
    readonly blobSha256: string;
    readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
    readonly byteLength: number;
    readonly width?: number;
    readonly height?: number;
    readonly name?: string;
    readonly sourcePath?: string;
  }[];
}

/** 传给托管会话工厂的审批请求原样透传；内核不解读其内容，只负责投影与结算。 */
export type { ApprovalRequest };
