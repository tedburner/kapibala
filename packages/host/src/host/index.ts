/** Node 宿主窄入口；不重导出 CLI 启动、输入协调器、终端渲染或原始资源句柄。 */
export {
  createManagedSession,
  type ManagedSessionOptions,
  type ManagedSessionConfiguration,
  type ManagedHostSession,
} from './managed-session.js';
export { PresentationStore } from './presentation-store.js';
export { SessionPresentation, presentationScope } from './session-presentation.js';
export { projectHistory, displayMessageId, displayBlockId } from './history-projection.js';
export { projectStatusFacts, GitStatusCache, type GitStatusCacheOptions } from './status-facts.js';
export { TaskObservation, type TaskObservationScope } from './task-observation.js';
export { redactText, redactCommonSecrets, StreamingRedactor } from './redaction.js';
export {
  redactPresentationState,
  redactViewMessage,
  redactViewBlock,
  redactPresentationChange,
  type PublicTextRedactor,
} from './public-projection.js';
export {
  type UserSettings,
  type LoadSettingsOptions,
  type LoadedSettings,
  BUILTIN_PROFILES,
  DEFAULT_MODEL_ID,
  API_KEY_ENV_NONE,
  resolveBaseURL,
  loadSettings,
  loadGlobalSettingsForWrite,
  mutateGlobalSettings,
  getGlobalSettingsPath,
  isProjectTrusted,
  trustProject,
  credentialGroup,
  describeCredentialGroup,
  resolveApiKeyDetailed,
  ensureProfile,
  updateProfileApiKey,
} from './settings.js';
export {
  PROVIDER_METAS,
  CUSTOM_PROVIDER_KEY,
  CUSTOM_VENDOR_KEY_PREFIX,
  listProviderMetas,
  providerCategory,
  type ProviderMeta,
} from './providers.js';

export {
  HOST_SUBSYSTEM_LOG_MANIFEST,
  HostObservabilityHub,
} from './observability.js';
export type {
  DiagnosticBundle,
  HostObservabilityHubOptions,
  HostSubsystemLogEntry,
} from './observability.js';
export {
  ContextInspector,
  inspectExternalSessionContext,
} from './context/index.js';
export type {
  ContextInspectorOptions,
  InspectManagedContextInput,
  SubagentUsageSnapshot,
} from './context/index.js';
export { BlobStore, DEFAULT_BLOB_STORE_MAX_BYTES } from './media/index.js';
export type { BlobStoreOptions, StageImageOptions } from './media/index.js';
export {
  PERMISSIONS_CONFIG_FILE,
  PermissionsConfigService,
  getGlobalPermissionsPath,
  getProjectPermissionsPath,
} from './resource/permissions-config.js';
export type { PermissionsConfigServiceOptions } from './resource/permissions-config.js';
export {
  TRUST_DIGESTS_FILE,
  TrustDigestsStore,
  computeContentSha256,
  computeFileSha256,
  normalizeTrustProjectRoot,
} from './resource/trust-digests.js';
export type { TrustDigestKind, TrustDigestRecord } from './resource/trust-digests.js';
export {
  v0116HostApi,
  type CollaborationAgentRef,
  type CollaborationFinding,
  type CollaborationReviewReport,
  type CollaborationRun,
  type CollaborationTarget,
  type CollaborationUpdateEvent,
  type CrossProjectSessionSearchItem,
  type CrossProjectSessionSearchResult,
  type ExternalActiveTurnBaseline,
  type ExternalPromptInput,
  type ExternalPromptReferenceInput,
  type ExternalReferenceDisplayItem,
  type FileReferenceSelection,
  type FormattedExternalPrompt,
  type PublicTrustedProjectInfo,
  type TrustedProjectFileSnippet,
} from './v0116-exports.js';
export {
  assembleFileReferenceBlocks,
  formatReferencesForExternalPrompt,
  readCombinedReferenceBlocks,
  readFileReferenceBlocks,
} from './reference-blocks.js';
export * from './v0119-exports.js';
export {
  listVerifiedTrustedProjects,
  readTrustedProjectFileSnippet,
  resolveAuthorizedProjectForReference,
  resolveProjectKeyForRoot,
  resolveTrustedProjectRoot,
  searchTrustedProjectSessions,
} from './trusted-projects.js';
export {
  buildClaudeRestrictedReviewArgs,
  probeClaudeRestrictedReview,
  runClaudeRestrictedReview,
} from './external/review-driver.js';
export {
  CollaborationError,
  CollaborationReviewLedger,
  CollaborationReviewService,
} from './collaboration/index.js';
export {
  DEFAULT_HOOK_TIMEOUT_MS,
  HOOKS_CONFIG_FILE,
  HOOKS_STATE_FILE,
  HooksConfigService,
  MAX_HOOK_TIMEOUT_MS,
  attachHooksToSession,
  clampHookTimeoutMs,
  executeHookCommand,
  getGlobalHooksPath,
  getHooksStatePath,
  getProjectHooksPath,
  matchesHookTool,
} from './hooks/index.js';
export type {
  AttachHooksOptions,
  HookExecutionResult,
  HookStdinPayload,
  HooksConfigServiceOptions,
  ResolvedHookEntry,
} from './hooks/index.js';
export type { ManagedInspection } from './inspection.js';
export type { ReferenceSelection } from './reference-blocks.js';
export { CheckpointError, CheckpointService } from './checkpoint/index.js';
export type {
  CheckpointAvailability,
  CheckpointChangedFile,
  CheckpointDiffInput,
  CheckpointDiffResult,
  CheckpointErrorCode,
  CheckpointFileDiff,
  CheckpointRecord,
  CheckpointServiceOptions,
  RestoreCheckpointInput,
  RestoreCheckpointResult,
} from './checkpoint/index.js';
export {
  ExecutionRootCoordinator,
  WorktreeError,
  WorktreeService,
  verifyManagedWorktreeLink,
} from './worktree/index.js';
export type {
  ApplyWorktreeMergeOptions,
  ApplyWorktreeMergeResult,
  CreateWorktreeOptions,
  CreatedWorktree,
  RemoveWorktreeOptions,
  RemoveWorktreeResult,
  SessionWorktreeBinding,
  WorktreeChangedFile,
  WorktreeDiffResult,
  WorktreeErrorCode,
  WorktreeFileDiff,
  WorktreeMergePreview,
  WorktreeRecord,
  WorktreeServiceOptions,
  WorktreeStatus,
} from './worktree/index.js';
