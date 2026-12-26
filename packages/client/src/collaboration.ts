/**
 * @fileoverview 跨端共享客户端协作审查、跨项目引用与外部会话重命名契约及方法封装（零 Node/Host 依赖）。
 */

import type { DaemonConnection } from './types.js';

/** 协作审查参与方身份引用。 */
export interface ClientCollaborationAgentRef {
  readonly kind: 'native' | 'custom_agent' | 'external';
  readonly id: string;
  readonly label?: string;
}

/** 协作审查目标范围联合类型。 */
export type ClientCollaborationTarget =
  | {
      readonly kind: 'turn_delta';
      readonly turnId?: string;
      readonly baselineTree?: string;
      readonly snapshotTree?: string;
    }
  | {
      readonly kind: 'uncommitted_changes';
      readonly baselineTree?: string;
      readonly snapshotTree?: string;
    }
  | { readonly kind: 'commit'; readonly commitSha: string; readonly parentSha?: string }
  | {
      readonly kind: 'reply_advisory';
      readonly turnId?: string;
      readonly messageId?: string;
      readonly replyText?: string;
    };

/** 协作审查轻量级增量事件（对应 `collaboration/updated` 通知）。 */
export interface ClientCollaborationUpdateEvent {
  readonly runId: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly version: number;
  readonly phase: string;
  readonly round: number;
  readonly status: string;
  readonly pendingAction?: string;
  readonly summary?: string;
  readonly timestamp: number;
}

/** `collaboration/resume` 动作枚举。 */
export type ClientCollaborationResumeAction =
  | 'send_fix'
  | 'send_fix_on_latest_tree'
  | 're_review_latest_tree'
  | 'retry_invalid_round'
  | 'accept_and_finish'
  | 'update_finding_dispositions';

/** 客户端协作审查只读摘要（不依赖宿主持久化实现）。 */
export interface ClientCollaborationRunSummary {
  readonly runId: string;
  readonly projectKey: string;
  readonly sessionId: string;
  readonly status: string;
  readonly phase: string;
  readonly validRoundsCompleted: number;
  readonly currentRound: number;
  readonly maxRounds: number;
  readonly version: number;
  readonly seq: number;
  readonly pendingAction?: string;
  readonly pendingReason?: string;
}

/** 跨项目文件片段只读响应。 */
export interface ClientFileReferenceSnippet {
  readonly sourceProjectKey: string;
  readonly projectDisplayName: string;
  readonly isCrossProject: boolean;
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly text: string;
  readonly truncated: boolean;
  readonly contentDigest: string;
}

/** 经已认证 `DaemonConnection` 发起多 Agent 协作审查。 */
export function startCollaborationReview(
  conn: DaemonConnection,
  params: {
    readonly workspaceRoot: string;
    readonly sessionId: string;
    readonly isExternal?: boolean;
    readonly anchorTurnId?: string;
    readonly requestId?: string;
    readonly reviewer: ClientCollaborationAgentRef;
    readonly target: ClientCollaborationTarget;
    readonly taskSummary?: string;
    readonly mode?: 'iterative_review' | 'fixed_snapshot_multi_review';
    readonly maxRounds?: number;
    readonly multiReviewCount?: number;
    readonly autoFix?: boolean;
    readonly requireChecksPassed?: boolean;
  },
): Promise<{ readonly run: ClientCollaborationRunSummary }> {
  return conn.request('collaboration/start', params);
}

/** 查询单个或会话关联的协作审查状态快照。 */
export function getCollaborationReview(
  conn: DaemonConnection,
  params: {
    readonly workspaceRoot: string;
    readonly runId?: string;
    readonly sessionId?: string;
    readonly afterSeq?: number;
  },
): Promise<{
  readonly run: ClientCollaborationRunSummary | null;
  readonly runs?: readonly ClientCollaborationRunSummary[];
}> {
  return conn.request('collaboration/get', params);
}

/** 分页读取指定轮次的脱敏审查报告。 */
export function getCollaborationReport(
  conn: DaemonConnection,
  params: {
    readonly workspaceRoot: string;
    readonly runId: string;
    readonly round: number;
    readonly cursor?: number;
    readonly limit?: number;
  },
): Promise<{
  readonly runId: string;
  readonly round: number;
  readonly report: Record<string, unknown>;
  readonly nextCursor?: number;
  readonly totalFindings: number;
}> {
  return conn.request('collaboration/report', params);
}

/** 带乐观锁版本号恢复、回传修复或更新问题处置。 */
export function resumeCollaborationReview(
  conn: DaemonConnection,
  params: {
    readonly workspaceRoot: string;
    readonly runId: string;
    readonly expectedVersion: number;
    readonly action: ClientCollaborationResumeAction;
    readonly findingDispositions?: readonly {
      readonly findingId: string;
      readonly action: 'adopt' | 'dismiss' | 'reopen';
      readonly userNote?: string;
    }[];
    readonly selectedFindingIds?: readonly string[];
  },
): Promise<{ readonly run: ClientCollaborationRunSummary }> {
  return conn.request('collaboration/resume', params);
}

/** 幂等取消协作审查运行并保留已完成轮次证据。 */
export function cancelCollaborationReview(
  conn: DaemonConnection,
  params: {
    readonly workspaceRoot: string;
    readonly runId: string;
    readonly reason?: string;
  },
): Promise<{ readonly run: ClientCollaborationRunSummary }> {
  return conn.request('collaboration/cancel', params);
}

/** 重命名外部代理会话展示标题（活跃与归档会话均支持）。 */
export function renameExternalSession(
  conn: DaemonConnection,
  params: { readonly sessionId: string; readonly title: string },
): Promise<{ readonly sessionId: string; readonly title: string; readonly customTitle: true }> {
  return conn.request('external/rename', params);
}

/** 按不透明 `sourceProjectKey` 与相对路径只读读取跨项目文件/行段片段。 */
export function readCrossProjectReferenceFile(
  conn: DaemonConnection,
  params: {
    readonly workspaceRoot: string;
    readonly sourceProjectKey?: string;
    readonly relativePath: string;
    readonly startLine?: number;
    readonly endLine?: number;
  },
): Promise<ClientFileReferenceSnippet> {
  return conn.request('reference/readFile', params);
}
