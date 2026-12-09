import type { PendingApproval, WireEvent } from './types.js';
import type { DEFAULT_LIMITS } from './version.js';

/** 握手预算逐项为正整数，产品升级不能放宽客户端本地硬上限。 */
export type ProtocolLimits = { readonly [K in keyof typeof DEFAULT_LIMITS]: number };
/** 公开历史块只保留现有投影字段，不能携带 Provider 私有状态或工具原始参数。 */
export type PublicHistoryBlock = {
  kind: 'text' | 'thinking' | 'tool_result' | 'tool_use';
  text: string;
};
/** 可重建展示消息；不承担 canonical 存储或授权恢复职责。 */
export type PublicHistoryMessage = {
  id: string;
  role: string;
  state: string;
  blocks: PublicHistoryBlock[];
};
/** 快照身份和水位；观察者 controlEpoch 为空，空流 seq 为零。 */
export type SnapshotMetadata = {
  sessionId: string;
  streamEpoch: string;
  controlEpoch: string;
  serverInstanceId: string;
  seq: number;
  conversationId: string;
  runId: string | null;
  pendingApprovals: PendingApproval[];
  openSessions: number;
  maxOpenSessions: number;
};
/** 后续页只含字符串片段与游标，不能单独解析为完整正文。 */
export type SnapshotPage = { chunk: string; cursor: string | null };
/** 首块沿用 wire 1.0 的元数据加分块形状。 */
export type WireSnapshot = SnapshotMetadata & SnapshotPage;
/** 完整逻辑正文仍来自 canonical 公开投影及同水位的活动事件。 */
export type SnapshotBody = { history: PublicHistoryMessage[]; live: WireEvent[] };
/** Node 客户端完成重组后的结果；保留原有空 chunk 和 null cursor 以兼容正常调用。 */
export type ClientSnapshot = SnapshotMetadata & SnapshotBody & { chunk: ''; cursor: null };
