/**
 * Kapibala UI 2.0 阶段 3 内联全能输入坞视图面统一公共入口（显式命名重导出，禁用 `export *`）。
 */
export {
  ApprovalDeck,
  type ApprovalDeckProps,
  sanitizeApprovalDisplayText,
} from './ApprovalDeck.js';
export {
  type CollaborationActionKind,
  CollaborationIntentBar,
  type CollaborationIntentBarProps,
  type CollaborationIntentDraft,
  type CollaborationReviewScope,
  type CollaborationReviewerOption,
  formatCollaborationIntentSummary,
} from './CollaborationIntentBar.js';
export { ComposerDock, type ComposerDockProps } from './ComposerDock.js';
export {
  AttachImageButton,
  ComposerAttachmentsTray,
  type ComposerMediaBridge,
  useComposerImageStaging,
} from './ComposerAttachments.js';
export { ConfirmDeck } from './ConfirmDeck.js';
export {
  type ActiveWatchSummaryItem,
  type ContextUsageSummary,
  extractLocalhostPreviewUrl,
  LiveStatusStrip,
  type LiveStatusStripProps,
  type StatusStripMetricsSummary,
} from './LiveStatusStrip.js';
export {
  ModelHarnessPicker,
  type ModelHarnessPickerProps,
  type NativeSessionRole,
  type PickerHarnessOption,
  type PickerModelOption,
  type PickerProviderOption,
  type SelectedExternalHarness,
} from './ModelHarnessPicker.js';
export {
  type CommandFeedbackItem,
  type ComposerPermissionMode,
  type ComposerSendPayload,
  OmniComposer,
  type OmniComposerProps,
} from './OmniComposer.js';
export { QuestionDeck, type QuestionDeckProps } from './QuestionDeck.js';
export {
  type QueueFlushTracker,
  QueuedSendBar,
  dispatchComposerPayload,
  stepQueueFlushTracker,
} from './QueuedSendBar.js';
export {
  AT_REFERENCE_TAB_ORDER,
  type AgentCatalogOption,
  type AtReferenceTab,
  buildCompletionEntries,
  buildUnifiedCompletionEntries,
  type ComposerCompletionCatalogProps,
  type ComposerCompletionEntry,
  escapeInertReferenceTitle,
  type PopoverKeyAction,
  type ReferenceMessageHit,
  ReferencePopover,
  type ReferencePopoverProps,
  type ReferenceScopeFilter,
  type ReferenceSessionCandidate,
  resolveActiveTrigger,
  resolvePopoverKeyAction,
  type SkillCatalogOption,
  type SlashCommandOption,
  stepAtReferenceTab,
} from './ReferencePopover.js';
export {
  type ComposerFileDropBridge,
  KPBL_INTERNAL_FILE_MIME,
  type ResolvedDroppedFile,
  buildFileReferenceChip,
  classifyDroppedFiles,
  formatFileChipLabel,
  parseInternalFileDropPayload,
  useComposerDropAndRefs,
} from './useComposerDropAndRefs.js';
