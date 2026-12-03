/** 纯展示入口；导入不会初始化终端或会话，发布子路径在工程接入阶段配置。 */
export { matchCommandCandidates, moveCommandSelection, selectCommandWindow } from './commands.js';
export type {
  CommandCandidate,
  CommandMatch,
  CommandMatchKind,
  CommandWindow,
} from './commands.js';
export {
  createPresentation,
  isBlockExpanded,
  reducePresentation,
  selectMessages,
} from './reducer.js';
export { summarizeToolGroup } from './tool-summary.js';
export type { ToolGroupSummary } from './tool-summary.js';
export type {
  ViewEvidence,
  ViewEvidenceChangeFile,
  ViewEvidenceChangeStatus,
  ViewEvidenceDelegation,
  ViewEvidenceDelegationState,
  ViewEvidenceMcpServer,
  ViewEvidenceReference,
  ViewEvidenceSummary,
} from './evidence.js';
export type {
  OperationPhase,
  OperationResult,
  PresentationChange,
  PresentationEvent,
  PresentationState,
  ViewArtifact,
  ViewBlock,
  ViewIdentity,
  ViewImageAttachment,
  ViewImageMediaType,
  ViewMessage,
  ViewNotice,
  ViewOperation,
  ViewResourceProvenance,
  ViewRetryStatus,
  ViewTodoItem,
  ViewTodoState,
  ViewTodoStatus,
  ViewTool,
  ViewTurnMeta,
  ViewUsage,
} from './types.js';
export type {
  ViewCheckpointItem,
  ViewDiffSummary,
  ViewFileDiff,
  ViewMergePreview,
  ViewWorktreeSummary,
} from './workbench.js';
export type {
  ViewExternalApproval,
  ViewExternalConfigCategory,
  ViewExternalConfigChoice,
  ViewExternalConfigOption,
  ViewExternalHarness,
  ViewExternalHarnessProbe,
  ViewExternalSession,
  ViewExternalSessionStatus,
  ViewExternalSnapshot,
  ViewExternalTemplate,
  ViewExternalTransport,
} from './external.js';
export { VIEW_LOG_DOMAINS } from './logs.js';
export type {
  ViewDiagnosticBundle,
  ViewLogChannel,
  ViewLogEvent,
  ViewLogFieldValue,
  ViewLogLevel,
  ViewLogProcess,
  ViewLogQueryFilter,
  ViewLogStats,
} from './logs.js';
export { VIEW_CONTEXT_CATEGORY_ORDER } from './context.js';
export type {
  ViewContextBrowserItem,
  ViewContextCategoryKey,
  ViewContextCategorySummary,
  ViewContextInspection,
  ViewContextTimingStats,
  ViewContextToolSchemaItem,
  ViewContextTrendPoint,
  ViewFleetSubagentItem,
  ViewFleetUsage,
} from './context.js';
export type {
  ViewQuestionAnswer,
  ViewQuestionItem,
  ViewQuestionOption,
  ViewQuestionRequest,
  ViewQuestionResolution,
} from './question.js';
export type {
  ViewApprovalBatchItem,
  ViewApprovalImpact,
  ViewApprovalRequest,
  ViewPermissionProjectStatus,
  ViewPermissionRiskClass,
  ViewPermissionRule,
  ViewPermissionRuleEffect,
  ViewPermissionRuleScope,
  ViewPermissionRulesSnapshot,
  ViewSuggestedPermissionRule,
} from './permissions.js';
export type {
  ViewHookEntry,
  ViewHookEvent,
  ViewHookScope,
  ViewHooksProjectStatus,
  ViewHooksSnapshot,
} from './hooks.js';
