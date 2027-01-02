import type { EventLogger } from '@kiturone/kapibala';
import type { AssigneeRef, ExecutionSpec } from '../bots/types.js';
import type { BoardsStore } from './store.js';
/**
 * @fileoverview Boards 四列看板自动调度的数据契约、状态枚举与可执行拒绝码。
 */

/** 四列固定泳道标识。 */
export type BoardColumn = 'todo' | 'doing' | 'review' | 'done';

/** 待办卡片的认领护栏状态：`draft` 草稿绝不被 Agent 或自动调度触碰。 */
export type BoardTodoReadiness = 'draft' | 'ready';

/** 卡片关联会话的实时运行状态。 */
export type BoardCardRunStatus = 'idle' | 'dispatched' | 'running' | 'waiting' | 'failed';

/** 卡片优先级。 */
export type BoardCardPriority = 'low' | 'medium' | 'high';

/** 单条卡片状态流转历史事件（单卡上限 40 条）。 */
export interface BoardCardHistoryEvent {
  readonly at: number;
  readonly event:
    | 'created'
    | 'moved'
    | 'started'
    | 'submitted'
    | 'rejected'
    | 'error'
    | 'archived'
    | 'reassigned';
  readonly from?: BoardColumn;
  readonly to?: BoardColumn;
  readonly note?: string;
}

/** 改派两阶段冻结态：锁内标记 freezing 立即阻断新派发与迟到回调。 */
export interface BoardCardFreezeState {
  readonly freezing: boolean;
  readonly freezeGeneration: number;
  readonly previousDispatchId?: string;
  readonly targetAssignee?: AssigneeRef;
}

/** 看板任务卡片实体。 */
export interface BoardCard {
  readonly assignee?: AssigneeRef;
  readonly executionSpec?: ExecutionSpec;
  readonly sourceKey?: string;
  readonly sourceInboxItemId?: string;
  readonly bindingState?: 'unbound_bot' | 'unbound_team';
  readonly assigneeLabel?: string;
  /** 负责人归属代次：每次改派递增，阻断旧派发越代回调。 */
  readonly assignmentRevision?: number;
  readonly freezeState?: BoardCardFreezeState;
  /** 群聊冻结上下文快照引用（仅存受管目录，严禁导出至项目共享看板）。 */
  readonly originSnapshotId?: string;
  readonly sharedOrigin?: {
    boardId: string;
    cardId: string;
    digest: string;
    ownership: string;
    localDigest: string;
  };
  readonly id: string;
  readonly boardId: string;
  readonly title: string;
  readonly body: string;
  readonly column: BoardColumn;
  readonly order: number;
  /** 仅在 `column === 'todo'` 时生效；新建卡片默认 `draft`。 */
  readonly readiness: BoardTodoReadiness;
  readonly priority: BoardCardPriority;
  readonly tags: readonly string[];
  /** 前置依赖卡片 ID；任一依赖未达 `review` / `done` 前阻止派发。 */
  readonly dependsOn: readonly string[];
  /** 可选覆盖执行代理标识（`native` 或外部代理 ID）。 */
  readonly agent?: string;
  /** 是否在独立 Worktree 中启动会话；缺省继承看板默认配置。 */
  readonly useWorktree?: boolean;
  /** 关联的真实会话 ID（仅派发后存在）。 */
  readonly sessionId?: string;
  readonly runStatus: BoardCardRunStatus;
  /** 标识异步派发批次，跨进程仅在确认原进程退出后恢复等待。 */
  readonly dispatchId?: string;
  /** 受管蜂群根卡，只有绑定运行的验收结果可以提交。 */
  readonly swarmRunId?: string;
  readonly ownerPid?: number;
  /** 等待审批或运行出错时置 true，与 GTD `needs-you` 联动。 */
  readonly needsYou: boolean;
  /** 最近一次提交验收或回合结束的脱敏摘要。 */
  readonly lastReply?: string;
  /** 最近一次派发或运行失败原因。 */
  readonly error?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly history: readonly BoardCardHistoryEvent[];
}

/** 普通卡片补丁不接收派发身份、执行者绑定及共享来源。 */
export type BoardCardPatch = Partial<
  Pick<
    BoardCard,
    | 'title'
    | 'body'
    | 'readiness'
    | 'priority'
    | 'tags'
    | 'dependsOn'
    | 'agent'
    | 'useWorktree'
    | 'order'
  >
>;

/** 看板实体。 */
export interface Board {
  readonly imported?: boolean;
  readonly id: string;
  readonly name: string;
  readonly projectKey: string;
  readonly workspaceRoot: string;
  /** 是否开启自动认领；默认 `false`，避免无人值守自动消耗额度。 */
  readonly autoClaim: boolean;
  /** WIP 同时在途上限（1–10，默认 3）。 */
  readonly parallel: number;
  /** 默认是否为派发卡片分配独立 Worktree。 */
  readonly defaultWorktree: boolean;
  /** 默认执行代理（`native` 或外部代理 ID）。 */
  readonly defaultAgent: string;
  /** 是否同步写入 `<workspaceRoot>/.kapibala/boards.json` 供团队 Git 共享。 */
  readonly syncToProject: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** 看板与卡片聚合视图（含各列计数与剩余 WIP 名额）。 */
export interface BoardView {
  readonly board: Board;
  readonly cards: readonly BoardCard[];
  readonly counts: Readonly<Record<BoardColumn, number>> & {
    readonly needsYou: number;
    readonly availableWipSlots: number;
  };
}

/** v2 含蜂群绑定，v3 含 Bot 负责人或共享来源，v4 含 Team 负责人或改派代次；旧宿主必拒读。 */
export interface BoardsLedgerFile {
  readonly version: 1 | 2 | 3 | 4;
  readonly boards: readonly Board[];
  readonly cards: readonly BoardCard[];
}

/** 可执行的看板调度拒绝码（供 UI 与 Agent 自主判断等待或换卡）。 */
export type BoardRejectCode =
  | 'board_not_found'
  | 'card_not_found'
  | 'wip_full'
  | 'blocked_by_dependency'
  | 'draft_locked'
  | 'dispatch_unavailable'
  | 'invalid_column'
  | 'project_sync_forbidden';

/** 看板调度操作结果。 */
export type BoardActionResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: BoardRejectCode; readonly message: string };

/** 注入给卡片会话的看板上下文折叠分隔标记。 */
export const BOARD_CONTEXT_MARKER = '\n\n---\n[Board context]';
/** 单板卡片硬上限。 */
export const MAX_CARDS_PER_BOARD = 500;
/** 单卡历史事件硬上限。 */
export const MAX_HISTORY_PER_CARD = 40;
/** WIP 并发上限允许范围。 */
export const MIN_BOARD_PARALLEL = 1;
export const MAX_BOARD_PARALLEL = 10;
export const DEFAULT_BOARD_PARALLEL = 3;
/** 宿主注入的会话启动与追问桥接（解耦原生会话与外部代理实现）。 */
export interface BoardSessionDispatcher {
  /** 持久化确认后才挂接运行结果。认领失效时通知派发方撤销刚启动的运行。 */
  committed?(sessionId: string, cardId: string, accepted: boolean): void;
  /** 为卡片启动新会话并发送含 `[Board context]` 的首轮任务，返回会话 ID。 */
  startCardSession(input: {
    readonly board: Board;
    readonly card: BoardCard;
    readonly taskPrompt: string;
    readonly useWorktree: boolean;
    readonly agent: string;
  }): Promise<{ readonly sessionId: string }>;
  /** 向卡片已有会话发送打回反馈或追问。 */
  sendToCardSession(input: {
    readonly board: Board;
    readonly sessionId: string;
    readonly text: string;
  }): Promise<void>;
}

/** 构造选项。 */
export interface BoardSchedulerOptions {
  readonly store: BoardsStore;
  readonly dispatcher?: BoardSessionDispatcher;
  readonly eventLogger?: EventLogger;
  readonly now?: () => number;
  readonly onChange?: () => void;
}
