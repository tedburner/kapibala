/**
 * @fileoverview 排队消息中途纠偏（Steer）派发辅助函数（保持 `OmniComposer.tsx` ≤ 450 行）。
 */

import type { ViewImageAttachment } from '@kiturone/kapibala-host/view-model';
import { create } from 'zustand';
import { resolveSteerTarget } from '../../../shared/contracts/browser-steer.js';
import { type QueuedFollowUp, type ReferenceChip, useSessionStore } from '../../stores/index.js';
import type { CollaborationIntentDraft } from './CollaborationIntentBar.js';

/** 斜杠命令单条执行反馈载荷。 */
export interface CommandFeedbackItem {
  readonly id: string;
  readonly lines: readonly string[];
}

/** 统一输入框提交载荷。 */
export interface ComposerSendPayload {
  readonly queued?: boolean;
  readonly text: string;
  readonly references: readonly ReferenceChip[];
  readonly attachments?: readonly ViewImageAttachment[];
  readonly collaboration?: CollaborationIntentDraft;
}

/**
 * 向原生会话宿主发送一条运行中 Steer 指令；外部代理或缺少上下文时返回 `false`。
 * 兼容 `native:<workspaceId>:<conversationId>` 与裸 `sessionId` 两种调用形态。
 */
export async function dispatchQueuedSteer(
  {
    workspaceId,
    sessionKey,
    steerRunId: runId,
  }: { workspaceId?: string | null; sessionKey?: string | null; steerRunId?: string },
  text: string,
): Promise<boolean> {
  if (!runId) return false;
  const target = resolveSteerTarget(workspaceId, sessionKey);
  if (!target) return false;
  const api = window.kapibala?.steer;
  if (!api) return false;
  try {
    const res = await api.send({
      workspaceId: target.workspaceId,
      sessionId: target.sessionId,
      input: text,
      runId,
      messageId: crypto.randomUUID(),
    });
    return Boolean(res?.accepted);
  } catch {
    return false;
  }
}

/** 在组件切换期间保留预留状态，阻止队首自动发送与正在等待消费的纠偏重复。 */
export const useSteerPending = create<{ scopes: Set<string> }>(() => ({ scopes: new Set() }));
/** 附件、引用和命令必须保留原始语义，只能按正常追问发送。 */
export function canSteerText(item: QueuedFollowUp) {
  return (
    !!item.text.trim() &&
    !item.text.trimStart().startsWith('/') &&
    item.text.length <= 8192 &&
    !item.references.length &&
    !item.attachments?.length
  );
}
/** 队列重排保留条目对象身份，确认消费后按当前身份删除，失败保留原位。 */
export async function reserveSteer(
  scope: string,
  item: QueuedFollowUp,
  send: (q: QueuedFollowUp) => boolean | Promise<boolean>,
) {
  const pending = useSteerPending.getState().scopes;
  if (
    pending.has(scope) ||
    !canSteerText(item) ||
    !useSessionStore.getState().queuedSendByKey[scope]?.includes(item)
  )
    return;
  useSteerPending.setState({ scopes: new Set(pending).add(scope) });
  try {
    if (await send(item)) {
      const state = useSessionStore.getState();
      const index = state.queuedSendByKey[scope]?.indexOf(item) ?? -1;
      if (index >= 0) state.removeQueuedSendAt(scope, index);
    }
  } catch {
    /* 保留原消息供正常追问 */
  } finally {
    const scopes = new Set(useSteerPending.getState().scopes);
    scopes.delete(scope);
    useSteerPending.setState({ scopes });
  }
}
