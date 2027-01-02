/**
 * @fileoverview 桌面端受控 IPC 与数据契约统一入口。
 *
 * 按稳定业务域拆分至 `./contracts/` 子模块，本文件仅做聚合导出以保持调用方零破坏迁移。
 */
export { encodedBytes } from './encoding.js';
export { DesktopPreferencesSchema, type DesktopPreferences } from './observations.js';
export type {
  DesktopCollaborationAgentRef,
  DesktopCollaborationFinding,
  DesktopCollaborationReviewReport,
  DesktopCollaborationRun,
  DesktopCollaborationTarget,
  DesktopCollaborationUpdateEvent,
  DesktopInlineCollaborationIntent,
  DesktopReferenceSelection,
} from './contracts/cross-project-collab.js';
export {
  LIMITS,
  ProfileDraftSchema,
  ProjectNameSchema,
  type DesktopError,
  type ProfileDraft,
} from './contracts/primitives.js';
export {
  PresentationEventSchema,
  PresentationStateSchema,
  WorktreeSummarySchema,
  type WorktreeSummary,
} from './contracts/presentation.js';
export type {
  DesktopQuotaGroup,
  DesktopQuotaResult,
} from './contracts/external-terminal.js';
export {
  ContextInspectionSchema,
  DiagnosticBundleSchema,
  LogEventSchema,
  LogStatsSchema,
} from './contracts/observability.js';
export { PARAMS, type Method, type Params } from './contracts/params.js';
export {
  RESULTS,
  type Approval,
  type Output,
  type RunReceipt,
  type Workspace,
} from './contracts/results.js';
export {
  NOTIFICATION,
  NotificationSchema,
  ReplySchema,
  RequestSchema,
  notificationLane,
  type InteractionRequest,
  type Notification,
  type PendingQuestion,
} from './contracts/notifications.js';
export type { DesktopAPI } from './contracts/desktop-api.js';
