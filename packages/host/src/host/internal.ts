/** 宿主层内部门面：供仓库内 CLI 与桌面 agent-host 消费的显式命名导出清单（严禁 `export *`）。 */
export { EXPLICIT_SKILL_KICKOFF, buildTodoState, projectHistory } from './history-projection.js';
export { buildSessionEvidence, type SessionEvidenceInput } from './evidence.js';
export {
  createManagedSession,
  createManagedSessionResources,
  loadCredentialSecrets,
} from './managed-session.js';
export {
  attachMcpToSession,
  bindSessionMcpPlugin,
  createCliServerStartAuthorizer,
  getSessionMcpPlugin,
  readMcpConfigFile,
  resolveCliMcpOptions,
} from './mcp.js';
export type { ResolvedHostMcpServerEntry } from './mcp.js';
export {
  CliModelBindings,
  PRIMARY_MODEL_ROLES,
  ROUTABLE_MODEL_ROLES,
  createModelBinding,
  parsePrimaryModelRole,
  resolveEffectiveApiKey,
} from './model-bindings.js';
export {
  probeModelCatalog,
  type ModelCatalogProbeOptions,
  type ModelCatalogProbeResult,
  type ModelCatalogProbeStatus,
} from './model-probe.js';
export { PresentationStore } from './presentation-store.js';
export { detectProjectRoot } from './project-root.js';
export {
  CUSTOM_PROVIDER_KEY,
  CUSTOM_VENDOR_KEY_PREFIX,
  PROVIDER_METAS,
  listBuiltinProviders,
  listProviderMetas,
  providerCategory,
} from './providers.js';
export type { ProviderMeta } from './providers.js';
export {
  assembleReferenceBlocks,
  readReferenceBlocks,
} from './reference-blocks.js';
export type { ReferenceAssemblyOptions, ReferenceSelection } from './reference-blocks.js';
// local-host/redaction.ts 兼容 shim 经 `export *` 间接消费本模块全量脱敏面，必须整体登记。
export {
  StreamingRedactor,
  containsSensitiveMarker,
  redactCommonSecrets,
  redactKnownSecrets,
  redactText,
  sanitizeDisplayText,
} from './redaction.js';
export { readTurnModelBinding, withTurnModelBinding } from './run-options.js';
export type { TurnModelBinding } from './run-options.js';
export { SessionPresentation, presentationScope } from './session-presentation.js';
export {
  API_KEY_ENV_NONE,
  BUILTIN_CATALOG_VERSION,
  BUILTIN_PROFILES,
  DEFAULT_MODEL_ID,
  createUserSettingsSkeleton,
  credentialGroup,
  describeCredentialGroup,
  detectProviderFamily,
  ensureProfile,
  getGlobalSettingsPath,
  isProjectTrusted,
  loadGlobalSettingsForWrite,
  loadSettings,
  migrateBuiltinCatalog,
  migrateGlobalSettingsCatalog,
  mutateGlobalSettings,
  normalizeGroupApiKeys,
  readRawGlobalSettings,
  resolveApiKey,
  resolveApiKeyDetailed,
  resolveBaseURL,
  saveGlobalSettings,
  trustProject,
  updateProfileApiKey,
} from './settings.js';
export type { LoadSettingsOptions, LoadedSettings, UserSettings } from './settings.js';
export { getCliSkillOptions, hasProjectSkills } from './skills.js';
export { getCliAgentRoots } from './agents.js';
export type { CliAgentOptions } from './agents.js';
export { GitStatusCache, projectStatusFacts } from './status-facts.js';
export {
  DEFAULT_DELEGATION_MAX_IDLE_MS,
  MAX_RETAINED_DELEGATIONS,
  countRetainedDelegations,
  listDelegationSessions,
  pruneDelegationSessions,
  readDelegationRequestEntries,
} from './delegations.js';
export type { DelegationSessionSummary, PruneDelegationOptions } from './delegations.js';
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
  SessionApprovalHub,
  TreeApprovalCache,
  createSubagentApprovalChannel,
} from './subagent-approval.js';
export type {
  SessionApprovalHubOptions,
  SubagentApprovalChannelOptions,
} from './subagent-approval.js';
export { createCliSubagentResumer, createCliSubagentRunner } from './subagent-runner.js';
export type { CliSubagentResumerOptions, CliSubagentRunnerOptions } from './subagent-runner.js';
export { TaskObservation } from './task-observation.js';
export { registerBuiltinTools } from './tool-registration.js';
export { WATCH_RESUME_INPUT, WatchService } from './watch/service.js';
export type {
  WatchFileSystem,
  WatchServiceOptions,
  WatchStateStore,
  WatchView,
} from './watch/service.js';
export {
  McpOAuthCredentialStore,
  buildOAuthAuthorizeUrl,
  classifyOAuthLoginErrorCode,
  createSecureMcpFetch,
  discoverMcpOAuth,
  exchangeOAuthCode,
  generatePkceAndState,
  registerOAuthClient,
  startLoopbackCallbackServer,
} from '@kiturone/kapibala-mcp';
export type { SafeStorageCodec } from '@kiturone/kapibala-mcp';
export { createWatchTools } from './watch/tools.js';
export type { WatchCancelInput, WatchStartInput } from './watch/tools.js';
export {
  evaluateCiWatchChecks,
  isAllowedCiEnvName,
  parseCiWatchTarget,
  pollGitHubCiStatus,
} from './watch/ci-status.js';
export {
  AUTOMATION_DENIED_TOOLS,
  CronHostRuntime,
  CronService,
  MAX_RETAINED_AUTOMATION_WORKTREES,
  computeNextRunAt,
  createCronTools,
  getSharedCronRuntime,
  parseCronExpression,
  shouldAutoRemoveAutomationWorktree,
  startSharedCronService,
} from './cron/index.js';
export type {
  AutomationMessageSource,
  AutomationRunRecord,
  AutomationTask,
  CronSchedule,
} from './cron/index.js';
export { formatModelError, formatModelFailureSummary } from './ui/model-errors.js';
export { describeRuntimeError } from './ui/runtime-errors.js';
export { sanitizeUntrustedOutput } from './ui/text-safety.js';
export {
  BUILTIN_TOOL_DISPLAY,
  formatMcpToolLabel,
  formatToolDetail,
  formatToolInvocation,
  formatToolResultSummary,
  resolveToolDisplay,
  sanitizeToolName,
} from './ui/tool-presentation.js';
export type { ToolDisplay } from './ui/tool-presentation.js';
export { gitWorkbench } from './worktree/git-workbench.js';
export { HOST_SUBSYSTEM_LOG_MANIFEST, HostObservabilityHub } from './observability.js';
export type {
  DiagnosticBundle,
  HostObservabilityHubOptions,
  HostSubsystemLogEntry,
} from './observability.js';
export { ContextInspector, inspectExternalSessionContext } from './context/index.js';
export type {
  ContextInspectorOptions,
  InspectManagedContextInput,
  SubagentUsageSnapshot,
} from './context/index.js';
export { BlobStore, DEFAULT_BLOB_STORE_MAX_BYTES } from './media/index.js';
export type { BlobStoreOptions, StageImageOptions } from './media/index.js';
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
export {
  getGlobalMcpConfigPath,
  getProjectMcpConfigPath,
  mutateGlobalMcpConfig,
  mutateMcpConfig,
  readMcpApprovalEntries,
  readMcpResourceSnapshot,
  resolveMcpConfigTarget,
} from './resource/mcp-config.js';
export type {
  McpApprovalEntry,
  McpConfigTarget,
  McpResourceSnapshot,
  McpServerSummary,
} from './resource/mcp-config.js';
export { readSkillsResourceSnapshot } from './resource/skills-catalog.js';
export type { SkillSummary, SkillsResourceSnapshot } from './resource/skills-catalog.js';
export {
  MCP_IMPORT_HARNESS_NAMES,
  MCP_PROVENANCE_FILE,
  importMcpServers,
  readImportedMcpProvenance,
  scanImportableMcpServers,
} from './resource/mcp-import.js';
export type {
  ImportedMcpProvenance,
  McpImportCandidate,
  McpImportConflict,
  McpImportHarness,
  McpImportOptions,
  McpImportOutcome,
  McpImportResult,
  McpImportScan,
  McpImportScope,
  McpImportSelection,
  McpImportSourceView,
} from './resource/mcp-import.js';
export {
  MCP_APPROVAL_FILE,
  McpServerApprovalStore,
  createApprovedStartAuthorizer,
  digestServerConfig,
} from './resource/mcp-approval.js';
export type {
  McpApprovalRecord,
  McpApprovalSource,
  McpApprovalStatus,
  McpApprovalTarget,
} from './resource/mcp-approval.js';
export {
  SKILL_IMPORT_HARNESS_NAMES,
  SKILL_IMPORT_LIMITS,
  SKILL_PROVENANCE_FILE,
  diffImportedSkill,
  importSkills,
  normalizeImportedSkill,
  readImportedSkillProvenance,
  scanImportableSkills,
} from './resource/skill-import.js';
export type {
  ImportedSkillProvenance,
  NormalizedImportedSkill,
  SkillImportCandidate,
  SkillImportConflict,
  SkillImportHarness,
  SkillImportOptions,
  SkillImportOutcome,
  SkillImportResult,
  SkillImportScan,
  SkillImportScope,
  SkillImportSelection,
  SkillImportSourceView,
  SkillImportStatus,
} from './resource/skill-import.js';
export {
  ExternalHarnessError,
  SAFE_NATIVE_SESSION_ID_PATTERN,
  isReservedObjectPropertyName,
  isValidNativeSessionId,
} from './external/types.js';
export {
  AGENT_IMPORT_HARNESS_NAMES,
  AGENT_IMPORT_LIMITS,
  AGENT_PROVENANCE_FILE,
  convertCodexToml,
  importAgents,
  scanImportableAgents,
  serializeAgentDocument,
} from './resource/agent-import.js';
export {
  REMOTE_SKILL_LIMITS,
  installRemoteSkill,
  parseTarArchive,
  readProvenance,
  resolveRemoteSkillSource,
  uninstallLocalSkill,
} from './resource/skill-remote-install.js';
export type {
  RemoteSkillInstallOptions,
  RemoteSkillInstallResult,
  RemoteSkillProvenance,
} from './resource/skill-remote-install.js';
export type {
  AgentImportCandidate,
  AgentImportConflict,
  AgentImportHarness,
  AgentImportOptions,
  AgentImportOutcome,
  AgentImportResult,
  AgentImportScan,
  AgentImportScope,
  AgentImportSelection,
  AgentImportStatus,
  ImportedAgentProvenance,
} from './resource/agent-import.js';
export type {
  ExternalApprovalDecision,
  ExternalApprovalOption,
  ExternalDriverOpenResult,
  ExternalDriverSessionHandle,
  ExternalErrorCode,
  ExternalEvent,
  ExternalHarnessDefinition,
  ExternalHarnessDriver,
  ExternalInspectResult,
  ExternalInspectStatus,
  ExternalTransportKind,
  ExternalTurnResult,
} from './external/types.js';
export {
  ENV_VAR_NAME_PATTERN,
  FORBIDDEN_EXTERNAL_ENV_KEYS,
  buildExternalLaunchEnv,
  resolveForwardedEnvSecrets,
} from './external/env.js';
export type {
  BuildExternalLaunchEnvOptions,
  ExternalLaunchEnvResult,
} from './external/env.js';
export {
  ExternalProcessSupervisor,
  getStandardCliFallbackDirs,
  resolveExternalCommand,
} from './external/process.js';
export type {
  ExternalCommandUnwrapKind,
  ExternalProcessCloseResult,
  ResolveExternalCommandOptions,
  ResolvedExternalCommand,
  SpawnExternalProcessOptions,
} from './external/process.js';
export {
  DEFAULT_EXTERNAL_MAX_FRAME_BYTES,
  NdjsonChannel,
} from './external/ndjson-channel.js';
export type {
  IncomingRpcRequestHandler,
  JsonRpcRequestId,
  NdjsonChannelOptions,
  NdjsonRequestOptions,
} from './external/ndjson-channel.js';
export { AcpStdioDriver } from './external/drivers/acp/acp-driver.js';
export type { AcpStdioDriverOptions } from './external/drivers/acp/acp-driver.js';
export { ClaudeCliDriver } from './external/drivers/claude-cli.js';
export type { ClaudeCliDriverOptions } from './external/drivers/claude-cli.js';
export { CodexAppServerDriver } from './external/drivers/codex-app-server.js';
export type { CodexAppServerDriverOptions } from './external/drivers/codex-app-server.js';
export {
  PiRpcDriver,
  buildPiLaunchArgs,
  ensurePiApprovalGuardExtension,
} from './external/drivers/pi-rpc.js';
export type { PiRpcDriverOptions } from './external/drivers/pi-rpc.js';
export {
  isAcpAuthRequiredError,
  resolveAcpFlavor,
} from './external/drivers/acp/flavors.js';
export type { AcpHarnessFlavor } from './external/drivers/acp/flavors.js';
export { ExternalTranscriptProjector } from './external/drivers/acp/projector.js';
export {
  extractAcpChunkText,
  normalizeAcpConfigSummary,
  normalizeAcpInitializeResult,
  normalizeAcpPermissionRequest,
  normalizeAcpPlanUpdate,
  normalizeAcpToolUpdate,
  normalizeAcpUsage,
} from './external/drivers/acp/tolerance.js';
export type { NormalizedAcpInitialize } from './external/drivers/acp/tolerance.js';
export {
  ACP_REGISTRY_TEMPLATES,
  BUILTIN_EXTERNAL_HARNESSES,
  findBuiltinExternalHarness,
} from './external/presets.js';
export type { AcpRegistryTemplate } from './external/presets.js';
export {
  EXTERNAL_HARNESSES_FILE_NAME,
  EXTERNAL_STATE_DIR_NAME,
  computeHarnessConfigDigest,
  getExternalHarnessesConfigPath,
  getExternalStateDirPath,
  listResolvedExternalHarnesses,
  mutateExternalHarnessesConfig,
  readExternalHarnessesConfig,
  removeCustomExternalHarness,
  resetBuiltinHarnessOverride,
  saveBuiltinHarnessOverride,
  toggleExternalHarness,
  upsertCustomExternalHarness,
} from './external/config.js';
export type {
  BuiltinHarnessOverride,
  CustomExternalHarnessInput,
  ExternalHarnessesConfigFile,
  ResolvedExternalHarnessEntry,
} from './external/config.js';
export {
  EXTERNAL_SESSIONS_FILE_NAME,
  EXTERNAL_SNAPSHOTS_DIR_NAME,
  ExternalSessionRegistry,
  MAX_EXTERNAL_ARCHIVE_BYTES,
  MAX_EXTERNAL_ARCHIVE_MESSAGES,
  MAX_RETAINED_EXTERNAL_SESSIONS,
} from './external/registry.js';
export type {
  ExternalSessionArchive,
  ExternalSessionRecord,
} from './external/registry.js';
export {
  ExternalSessionService,
  MAX_ACTIVE_EXTERNAL_PROCESSES,
} from './external/service.js';
export type { ExternalSessionServiceOptions } from './external/service.js';
export { createDelegateExternalTool } from './external/delegate-tool.js';
export type {
  DelegateExternalDeps,
  DelegateExternalInput,
  DelegateExternalResult,
} from './external/delegate-tool.js';
export { AcpServer, validateAcpMcpServers, ACP_MAX_SESSIONS } from './acp-server/index.js';
export type {
  AcpAgentSession,
  AcpMcpServer,
  AcpPermissionOutcome,
  AcpPermissionRequest,
  AcpPromptContent,
  AcpPromptImage,
  AcpServerOptions,
  AcpSessionFactory,
  AcpSessionUpdate,
  AcpStopReason,
} from './acp-server/index.js';
export {
  BUILTIN_EXCLUDES,
  CheckpointBucketMutex,
  CheckpointError,
  CheckpointService,
  DEFAULT_MAX_CHECKPOINT_BUCKET_BYTES,
  DEFAULT_MAX_CHECKPOINT_SESSIONS,
  DEFAULT_PRE_TURN_TIMEOUT_MS,
  MAX_SINGLE_FILE_PATCH_BYTES,
  MAX_TOTAL_DIFF_PATCH_BYTES,
  MAX_UNTRACKED_DIR_FILES,
  MAX_UNTRACKED_FILE_BYTES,
  MAX_UNTRACKED_TOTAL_BYTES,
  PRE_TURN_TIMEOUT_CIRCUIT_THRESHOLD,
  buildCleanGitEnv,
  computeExecutionRootHash,
  isUnsafeCheckpointRoot,
  runGit,
  splitNulStrings,
  toSafeRefSegment,
  truncateUtf8Safe,
} from './checkpoint/index.js';
export type {
  CapturePostTurnInput,
  CapturePreTurnInput,
  CapturePreTurnResult,
  CheckpointAvailability,
  CheckpointChangedFile,
  CheckpointDiffInput,
  CheckpointDiffResult,
  CheckpointErrorCode,
  CheckpointFileDiff,
  CheckpointRecord,
  CheckpointServiceOptions,
  ListCheckpointsInput,
  PruneCheckpointsInput,
  PruneCheckpointsResult,
  RestoreCheckpointInput,
  RestoreCheckpointResult,
  RunGitOptions,
  RunGitResult,
} from './checkpoint/index.js';
export {
  type ActiveExecutionRun,
  type AllocatedSubagentWorktree,
  type ApplyWorktreeMergeOptions,
  type ApplyWorktreeMergeResult,
  type CreateWorktreeOptions,
  type CreatedWorktree,
  DEFAULT_WORKTREE_COMMIT_MESSAGE,
  type ExecutionRemovalFence,
  ExecutionRootCoordinator,
  type ExecutionRunHandle,
  type ExecutionSubsystemKind,
  MAX_GIT_LINK_READ_BYTES,
  MAX_WORKTREE_FILE_PATCH_BYTES,
  MAX_WORKTREE_INCLUDE_FILE_BYTES,
  MAX_WORKTREE_INCLUDE_TOTAL_BYTES,
  MAX_WORKTREE_TOTAL_PATCH_BYTES,
  type RemoveWorktreeOptions,
  type RemoveWorktreeResult,
  type RunWorktreeGitOptions,
  type RunWorktreeGitResult,
  type SessionWorktreeBinding,
  type SubagentWorktreeProvider,
  type VerifyManagedWorktreeLinkInput,
  WORKTREE_BUCKET_MAX_RETRIES,
  WORKTREE_REGISTRY_FILE_NAME,
  type WorktreeChangedFile,
  type WorktreeDiffResult,
  WorktreeError,
  type WorktreeErrorCode,
  type WorktreeFileDiff,
  type WorktreeMergePreview,
  type WorktreeRecord,
  WorktreeRegistry,
  WorktreeService,
  type WorktreeServiceOptions,
  type WorktreeStatus,
  buildWorktreeGitEnv,
  copyWorktreeIncludeFiles,
  runWorktreeGit,
  sanitizeWorktreeSlug,
  toExecutionRootKey,
  verifyManagedWorktreeLink,
} from './worktree/index.js';
export {
  type DiscoveredPlugin,
  PLUGIN_LIMITS,
  type PluginDiagnostic,
  type PluginSummary,
  PluginsService,
  type PluginsServiceOptions,
  type PluginsSnapshot,
  buildPluginDiscoveryRoots,
  computePluginDigest,
  discoverPluginsSnapshot,
  isPluginDisabled,
  normalizePluginId,
  parseDeclarativePluginBundle,
  resolveContainedPluginPath,
} from './plugins/index.js';
export {
  type MemoryState,
  ProjectMemoryStore,
  type ProjectMemoryStoreOptions,
} from './memory/store.js';
export { type ForkSkillLauncherOptions, createForkSkillLauncher } from './fork-skill-launcher.js';
export {
  type InsightsDayBucket,
  type InsightsIndex,
  InsightsService,
  type InsightsServiceOptions,
  type InsightsSnapshot,
} from './insights/index.js';
export {
  type LspDiagnostic,
  type LspDiagnosticsResult,
  type LspServerStatus,
  LspService,
  type LspServiceOptions,
  type LspSnapshot,
  attachPostEditDiagnostics,
  listLanguageServers,
} from './lsp/index.js';
export { type ExternalCliHistorySource, v0115HostApi } from './v0115-commands.js';
