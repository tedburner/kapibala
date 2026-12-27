import { create } from 'zustand';
import type { Notification } from '../../shared/contracts.js';

type Review = Extract<Notification, { type: 'approval.reviewed' }>;
/** 仅缓存近期守卫摘要，按工作区、会话及调用隔离，不保存原始命令和裁决原文。 */
export const useReviewDecisions = create<ReadonlyMap<string, Review>>(() => new Map());
/** 主进程的实时通知可能先于工具投影到达，按稳定身份暂存后由工具行订阅。 */
export function rememberDecision(event: Review) {
  const next = new Map(useReviewDecisions.getState());
  next.set(`native:${event.workspaceId}:${event.conversationId}#${event.callId}`, event);
  if (next.size > 512) next.delete(next.keys().next().value!);
  useReviewDecisions.setState(next, true);
}
