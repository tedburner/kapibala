/**
 * @fileoverview 外部代理会话增量帧（`external.delta`）构建与合并纯函数。
 *
 * 设计取舍：
 * - 仅传输相对上一帧发生新增、变更或移除的外部代理消息与状态，替代全量快照推送；
 * - 供 Agent Host 侧差异计算与 Renderer 侧增量合流共用，零 Node/DOM 依赖。
 */

import type { Output } from './contracts.js';

export type ExternalSnapshot = Output<'external.snapshot'>;
export type ExternalMessage = ExternalSnapshot['messages'][number];

/** 外部代理单帧增量载荷（与 `contracts.ts` 中 `external.delta` 对齐）。 */
export interface ExternalDeltaPayload {
  sequence: number;
  baseSequence: number;
  messageOrder: string[];
  session: ExternalSnapshot['session'];
  truncatedArchive?: boolean;
  operation?: ExternalSnapshot['operation'];
  approvals: ExternalSnapshot['approvals'];
  plan?: ExternalSnapshot['plan'];
  notices: ExternalSnapshot['notices'];
  configOptions?: ExternalSnapshot['configOptions'];
  worktree?: ExternalSnapshot['worktree'];
  diffSummary?: ExternalSnapshot['diffSummary'];
  collaborationRunId?: string;
  upsertedMessages: ExternalMessage[];
  removedMessageIds: string[];
}

/** 计算两次外部会话快照之间的消息增量；首个快照以全量消息作为 upsertedMessages。 */
export function buildExternalDelta(
  prev: ExternalSnapshot | undefined,
  next: ExternalSnapshot,
): ExternalDeltaPayload {
  const prevById = new Map<string, string>();
  if (prev) {
    for (const msg of prev.messages) prevById.set(msg.id, JSON.stringify(msg));
  }
  const nextIds = new Set<string>();
  const upsertedMessages: ExternalMessage[] = [];
  for (const msg of next.messages) {
    nextIds.add(msg.id);
    const serialized = JSON.stringify(msg);
    if (prevById.get(msg.id) !== serialized) upsertedMessages.push(msg);
  }
  const removedMessageIds: string[] = [];
  for (const id of prevById.keys()) {
    if (!nextIds.has(id)) removedMessageIds.push(id);
  }
  return {
    sequence: next.sequence,
    baseSequence: prev?.sequence ?? 0,
    messageOrder: next.messages.map((m) => m.id),
    session: next.session,
    ...(next.truncatedArchive !== undefined ? { truncatedArchive: next.truncatedArchive } : {}),
    ...(next.operation !== undefined ? { operation: next.operation } : {}),
    approvals: next.approvals,
    ...(next.plan !== undefined ? { plan: next.plan } : {}),
    notices: next.notices,
    ...(next.configOptions !== undefined ? { configOptions: next.configOptions } : {}),
    ...(next.worktree !== undefined ? { worktree: next.worktree } : {}),
    ...(next.diffSummary !== undefined ? { diffSummary: next.diffSummary } : {}),
    ...(next.collaborationRunId !== undefined
      ? { collaborationRunId: next.collaborationRunId }
      : {}),
    upsertedMessages,
    removedMessageIds,
  };
}

/** 将增量帧合并到当前外部会话快照，保持消息顺序稳定并清理显式移除的旧条目。 */
export function applyExternalDelta(
  prev: ExternalSnapshot,
  delta: ExternalDeltaPayload,
): ExternalSnapshot {
  const merged = mergeMessages(prev, delta);
  return {
    session: delta.session,
    sequence: delta.sequence,
    ...(delta.truncatedArchive !== undefined ? { truncatedArchive: delta.truncatedArchive } : {}),
    messages: merged,
    ...(delta.operation !== undefined ? { operation: delta.operation } : {}),
    approvals: delta.approvals,
    ...(delta.plan !== undefined ? { plan: delta.plan } : {}),
    notices: delta.notices,
    ...(delta.configOptions !== undefined ? { configOptions: delta.configOptions } : {}),
    ...(delta.worktree !== undefined ? { worktree: delta.worktree } : {}),
    ...(delta.diffSummary !== undefined ? { diffSummary: delta.diffSummary } : {}),
    ...(delta.collaborationRunId !== undefined
      ? { collaborationRunId: delta.collaborationRunId }
      : {}),
  };
}

/** 允许合并多次发布，但差分必须精确衔接。顺序清单同时校验漏项、重复 ID 和删除。 */
export function mergeMessages<T extends { id: string }>(
  prev: { session: { id: string }; sequence: number; messages: readonly T[] },
  delta: {
    session: { id: string };
    sequence: number;
    baseSequence: number;
    messageOrder: string[];
    upsertedMessages: T[];
    removedMessageIds: string[];
  },
): T[] {
  if (
    prev.session.id !== delta.session.id ||
    prev.sequence !== delta.baseSequence ||
    delta.sequence < prev.sequence
  )
    throw new Error('EXTERNAL_RESYNC_REQUIRED');
  const items = new Map(prev.messages.map((m) => [m.id, m]));
  for (const id of delta.removedMessageIds) items.delete(id);
  for (const msg of delta.upsertedMessages) items.set(msg.id, msg);
  if (items.size !== delta.messageOrder.length) throw new Error('EXTERNAL_RESYNC_REQUIRED');
  return delta.messageOrder.map((id) => {
    const msg = items.get(id);
    if (!msg) throw new Error('EXTERNAL_RESYNC_REQUIRED');
    items.delete(id);
    return msg;
  });
}
