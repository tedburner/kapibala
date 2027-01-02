import { z } from 'zod';
import {
  DesktopPreferencesSchema,
  InspectionSchema,
  RuntimeSnapshotSchema,
} from '../observations.js';
import { V0118_NOTIFICATIONS } from './browser-steer.js';
import { collaborationUpdatedNotificationSchema } from './cross-project-collab.js';
import { externalSnapshot } from './external-terminal.js';
import { type Method, PARAMS } from './params.js';
import { PresentationEventSchema, approval, runReceipt } from './presentation.js';
import {
  LIMITS,
  error,
  id,
  message,
  mode,
  questionItemSchema,
  result,
  session,
  text,
  theme,
} from './primitives.js';
import { projectChanged } from './project-boards.js';

export const NOTIFICATION = z.discriminatedUnion('type', [
  ...V0118_NOTIFICATIONS,
  projectChanged,
  z
    .object({
      type: z.literal('session.runtimeChanged'),
      subscriptionId: id,
      snapshot: RuntimeSnapshotSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('session.runtimeInvalidated'),
      subscriptionId: id,
    })
    .strict(),
  session.extend({
    type: z.literal('session.inspectionInvalidated'),
    subscriptionId: id,
  }),
  session.extend({
    type: z.literal('session.inspectionChanged'),
    subscriptionId: id,
    snapshot: InspectionSchema,
  }),
  session.extend({
    subscriptionId: id,
    type: z.literal('presentation.chunk'),
    snapshotId: id,
    index: z.number().int().nonnegative(),
    count: z.number().int().positive().max(64),
    totalBytes: z.number().int().positive().max(LIMITS.snapshot),
    sequence: z.number().int().nonnegative(),
    data: text,
  }),
  session.extend({
    subscriptionId: id,
    type: z.literal('presentation.event'),
    event: PresentationEventSchema,
  }),
  session.extend({
    subscriptionId: id,
    type: z.literal('presentation.invalidated'),
    reason: text,
  }),
  approval.extend({ type: z.literal('approval.requested') }),
  // reason 说明审批为何关闭：超时/中止的自动拒绝与用户主动裁决要能区分，
  // 否则前端无法解释「从未见过审批入口却收到 PERMISSION_DENIED」的死锁现场。
  z
    .object({
      type: z.literal('approval.closed'),
      approvalId: id,
      reason: z.enum(['resolved', 'timeout', 'aborted']).optional(),
    })
    .strict(),
  session.extend({
    type: z.literal('interaction.requested'),
    requestId: id,
    kind: z.enum(['question', 'secret', 'select']),
    prompt: text,
    options: z
      .array(z.object({ value: text, label: text }).strict())
      .max(50)
      .optional(),
  }),
  session.extend({
    type: z.literal('interaction.closed'),
    requestId: id,
    reason: z.enum(['resolved', 'timeout', 'aborted']).optional(),
  }),
  session.extend({
    type: z.literal('question.requested'),
    conversationId: id,
    runId: id,
    requestId: id,
    toolCallId: id.optional(),
    questions: z.array(questionItemSchema).min(1).max(4),
  }),
  z
    .object({
      type: z.literal('question.closed'),
      requestId: id,
      reason: z.enum(['resolved', 'aborted']).optional(),
    })
    .strict(),
  z.object({ type: z.literal('run.changed'), receipt: runReceipt }).strict(),
  // 监视终态只带身份与状态：目标路径与文件内容留在宿主侧，系统通知也不需要它们。
  z
    .object({
      type: z.literal('watch.triggered'),
      sessionId: id,
      watchId: id,
      kind: z.enum(['file_change', 'port_ready', 'process_exit', 'ci_status']),
      state: z.enum(['fired', 'timeout', 'cancelled', 'orphaned']),
    })
    .strict(),
  z
    .object({
      type: z.literal('theme.changed'),
      mode: z.enum(['light', 'dark']),
    })
    .strict(),
  z
    .object({
      type: z.literal('preferences.changed'),
      preferences: DesktopPreferencesSchema,
    })
    .strict(),
  // 下载进度只用于界面反馈：主进程节流后发送，丢一帧不影响最终结果（结果走 RPC 回复）。
  z
    .object({
      type: z.literal('update.downloadProgress'),
      downloaded: z.number().int().nonnegative(),
      /** 未知总大小时为 0，页面不得据此计算百分比。 */
      total: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      type: z.literal('external.listChanged'),
      workspaceId: id.optional(),
    })
    .strict(),
  externalSnapshot
    .omit({ messages: true })
    .extend({
      type: z.literal('external.delta'),
      subscriptionId: id,
      sessionId: id,
      baseSequence: z.number().int().nonnegative(),
      messageOrder: z.array(id),
      upsertedMessages: z.array(message),
      removedMessageIds: z.array(id),
    })
    .strict(),
  z
    .object({
      type: z.literal('external.snapshotInvalidated'),
      subscriptionId: id,
      sessionId: id,
    })
    .strict(),
  z
    .object({
      type: z.literal('external.attention'),
      kind: z.enum(['approval_requested', 'turn_completed', 'turn_failed']),
      workspaceId: id,
      sessionId: id,
      title: text,
      harnessName: text,
    })
    .strict(),
  z
    .object({
      type: z.literal('terminal.data'),
      workspaceId: id,
      sessionKey: id,
      terminalId: id,
      data: text,
    })
    .strict(),
  z
    .object({
      type: z.literal('terminal.exit'),
      workspaceId: id,
      sessionKey: id,
      terminalId: id,
      exitCode: z.number().int().nullable(),
    })
    .strict(),
  collaborationUpdatedNotificationSchema,
  z.object({ type: z.literal('host.unavailable'), error }).strict(),
]);
/** 页面通知 Schema 别名，供测试与状态仓库统一引用校验。 */
export const NotificationSchema = NOTIFICATION;
/** 页面只能收到这些安全通知，不暴露 MessagePort 或原始 SessionEvent。 */
export type Notification = z.infer<typeof NOTIFICATION>;
/** 命令交互请求事件（question/select/secret）；应答经 interaction.reply 单点回传。 */
export type InteractionRequest = Extract<Notification, { type: 'interaction.requested' }>;
/** `ask_question` 工具触发的结构化澄清请求通知载荷。 */
export type PendingQuestion = Extract<Notification, { type: 'question.requested' }>;
/** 内部请求只允许登记业务入口；来源和资源归属由 Main/Host 继续校验。 */
export const RequestSchema = z
  .object({
    kind: z.literal('request'),
    requestId: z.uuid(),
    method: z.enum(Object.keys(PARAMS) as [Method, ...Method[]]),
    params: z.unknown(),
  })
  .strict();
/** 回复错误从业务错误 DTO 读取，成功载荷按对应方法二次验证。 */
export const ReplySchema = z.discriminatedUnion('ok', [
  z
    .object({
      kind: z.literal('reply'),
      requestId: id,
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reply'),
      requestId: id,
      ok: z.literal(false),
      error,
    })
    .strict(),
]);

const DATA_LANE_RE =
  /^(?:presentation\.(?:chunk|event)|session\.(?:runtime|inspection)Changed|external\.delta|terminal\.data)$/;
/** 每跳遵守同一业务分类；后台摘要和观察正文不能占用独立停止容量。 */
export function notificationLane(type: Notification['type']): 'data' | 'control' {
  return DATA_LANE_RE.test(type) ? 'data' : 'control';
}
