/**
 * @fileoverview 排队消息中途纠偏（Steer）派发辅助函数（保持 `OmniComposer.tsx` ≤ 450 行）。
 */

import type { ViewImageAttachment } from '@kiturone/kapibala-host/view-model';
import type { ReferenceChip } from '../../stores/index.js';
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

/** 向原生会话宿主发送一条运行中 Steer 指令；外部代理或缺少上下文时安全忽略。 */
export function dispatchQueuedSteer(
  workspaceId: string | null | undefined,
  sessionKey: string | null | undefined,
  text: string,
): void {
  if (!workspaceId || !sessionKey || sessionKey.startsWith('external:')) return;
  void window.kapibala?.steer
    ?.send({ workspaceId, sessionId: sessionKey, input: text })
    .catch(() => {});
}
