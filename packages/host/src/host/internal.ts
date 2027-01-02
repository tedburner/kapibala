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
  type ResolvedHostMcpServerEntry,
} from './mcp.js';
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
export { readSessionSwarm, sessionSwarm } from './swarm/runtime.js';
export { SwarmTemplates } from './swarm/templates.js';
export { SwarmService, type SwarmRecord } from './swarm/service.js';
export { detectProjectRoot } from './project-root.js';
export {
  CUSTOM_PROVIDER_KEY,
  CUSTOM_VENDOR_KEY_PREFIX,
  PROVIDER_METAS,
  type ProviderMeta,
  listBuiltinProviders,
  listProviderMetas,
  providerCategory,
} from './providers.js';
export {
  type ReferenceAssemblyOptions,
  type ReferenceSelection,
  assembleReferenceBlocks,
  readReferenceBlocks,
} from './reference-blocks.js';
// local-host/redaction.ts 兼容 shim 经 `export *` 间接消费本模块全量脱敏面，必须整体登记。
export {
  StreamingRedactor,
  containsSensitiveMarker,
  redactCommonSecrets,
  redactKnownSecrets,
  redactText,
  sanitizeDisplayText,
} from './redaction.js';
export {
  type TurnModelBinding,
  readTurnModelBinding,
  withTurnModelBinding,
} from './run-options.js';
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
  type LoadSettingsOptions,
  type LoadedSettings,
  type UserSettings,
  saveGlobalSettings,
  trustProject,
  updateProfileApiKey,
} from './settings.js';
export { getCliSkillOptions, hasProjectSkills } from './skills.js';
export { type CliAgentOptions, getCliAgentRoots } from './agents.js';
export { GitStatusCache, projectStatusFacts } from './status-facts.js';
export {
  DEFAULT_DELEGATION_MAX_IDLE_MS,
  type DelegationSessionSummary,
  MAX_RETAINED_DELEGATIONS,
  type PruneDelegationOptions,
  countRetainedDelegations,
  listDelegationSessions,
  pruneDelegationSessions,
  readDelegationRequestEntries,
} from './delegations.js';
export {
  PERMISSIONS_CONFIG_FILE,
  PermissionsConfigService,
  type PermissionsConfigServiceOptions,
  getGlobalPermissionsPath,
  getProjectPermissionsPath,
} from './resource/permissions-config.js';
export {
  TRUST_DIGESTS_FILE,
  type TrustDigestKind,
  type TrustDigestRecord,
  TrustDigestsStore,
  computeContentSha256,
  computeFileSha256,
  normalizeTrustProjectRoot,
} from './resource/trust-digests.js';
export {
  SessionApprovalHub,
  type SessionApprovalHubOptions,
  type SubagentApprovalChannelOptions,
  TreeApprovalCache,
  createSubagentApprovalChannel,
} from './subagent-approval.js';
export {
  type CliSubagentResumerOptions,
  type CliSubagentRunnerOptions,
  createCliSubagentResumer,
  createCliSubagentRunner,
} from './subagent-runner.js';
export { TaskObservation } from './task-observation.js';
export { registerBuiltinTools } from './tool-registration.js';
export {
  WATCH_RESUME_INPUT,
  type WatchFileSystem,
  WatchService,
  type WatchServiceOptions,
  type WatchStateStore,
  type WatchView,
} from './watch/service.js';
export {
  McpOAuthCredentialStore,
  type SafeStorageCodec,
  buildOAuthAuthorizeUrl,
  classifyOAuthLoginErrorCode,
  createSecureMcpFetch,
  discoverMcpOAuth,
  exchangeOAuthCode,
  generatePkceAndState,
  registerOAuthClient,
  startLoopbackCallbackServer,
} from '@kiturone/kapibala-mcp';
export { type WatchCancelInput, type WatchStartInput, createWatchTools } from './watch/tools.js';
export {
  evaluateCiWatchChecks,
  isAllowedCiEnvName,
  parseCiWatchTarget,
  pollGitHubCiStatus,
} from './watch/ci-status.js';
export { BotRuntime, createChannelBotInterceptor } from './bots/runtime.js';
export {
  AUTOMATION_DENIED_TOOLS,
  type AutomationMessageSource,
  type AutomationRunRecord,
  type AutomationTask,
  CronHostRuntime,
  type CronSchedule,
  CronService,
  MAX_RETAINED_AUTOMATION_WORKTREES,
  computeNextRunAt,
  createCronTools,
  getSharedCronRuntime,
  parseCronExpression,
  shouldAutoRemoveAutomationWorktree,
  startSharedCronService,
} from './cron/index.js';
export { formatModelError, formatModelFailureSummary } from './ui/model-errors.js';
export { describeRuntimeError } from './ui/runtime-errors.js';
export { sanitizeUntrustedOutput } from './ui/text-safety.js';
export {
  BUILTIN_TOOL_DISPLAY,
  type ToolDisplay,
  formatMcpToolLabel,
  formatToolDetail,
  formatToolInvocation,
  formatToolResultSummary,
  resolveToolDisplay,
  sanitizeToolName,
} from './ui/tool-presentation.js';
export { gitWorkbench } from './worktree/git-workbench.js';
export {
  type DiagnosticBundle,
  HOST_SUBSYSTEM_LOG_MANIFEST,
  HostObservabilityHub,
  type HostObservabilityHubOptions,
  type HostSubsystemLogEntry,
} from './observability.js';
export {
  ContextInspector,
  type ContextInspectorOptions,
  type InspectManagedContextInput,
  type SubagentUsageSnapshot,
  inspectExternalSessionContext,
} from './context/index.js';
export {
  BlobStore,
  type BlobStoreOptions,
  DEFAULT_BLOB_STORE_MAX_BYTES,
  type StageImageOptions,
} from './media/index.js';
export {
  type AttachHooksOptions,
  DEFAULT_HOOK_TIMEOUT_MS,
  HOOKS_CONFIG_FILE,
  HOOKS_STATE_FILE,
  type HookExecutionResult,
  type HookStdinPayload,
  HooksConfigService,
  type HooksConfigServiceOptions,
  MAX_HOOK_TIMEOUT_MS,
  type ResolvedHookEntry,
  attachHooksToSession,
  clampHookTimeoutMs,
  executeHookCommand,
  getGlobalHooksPath,
  getHooksStatePath,
  getProjectHooksPath,
  matchesHookTool,
} from './hooks/index.js';
export {
  type McpApprovalEntry,
  type McpConfigTarget,
  type McpResourceSnapshot,
  type McpServerSummary,
  getGlobalMcpConfigPath,
  getProjectMcpConfigPath,
  mutateGlobalMcpConfig,
  mutateMcpConfig,
  readMcpApprovalEntries,
  readMcpResourceSnapshot,
  resolveMcpConfigTarget,
} from './resource/mcp-config.js';
export {
  type SkillSummary,
  type SkillsResourceSnapshot,
  readSkillsResourceSnapshot,
} from './resource/skills-catalog.js';
export {
  type ImportedMcpProvenance,
  MCP_IMPORT_HARNESS_NAMES,
  MCP_PROVENANCE_FILE,
  type McpImportCandidate,
  type McpImportConflict,
  type McpImportHarness,
  type McpImportOptions,
  type McpImportOutcome,
  type McpImportResult,
  type McpImportScan,
  type McpImportScope,
  type McpImportSelection,
  type McpImportSourceView,
  importMcpServers,
  readImportedMcpProvenance,
  scanImportableMcpServers,
} from './resource/mcp-import.js';
export {
  MCP_APPROVAL_FILE,
  type McpApprovalRecord,
  type McpApprovalSource,
  type McpApprovalStatus,
  type McpApprovalTarget,
  McpServerApprovalStore,
  createApprovedStartAuthorizer,
  digestServerConfig,
} from './resource/mcp-approval.js';
export {
  type ImportedSkillProvenance,
  type NormalizedImportedSkill,
  SKILL_IMPORT_HARNESS_NAMES,
  SKILL_IMPORT_LIMITS,
  SKILL_PROVENANCE_FILE,
  type SkillImportCandidate,
  type SkillImportConflict,
  type SkillImportHarness,
  type SkillImportOptions,
  type SkillImportOutcome,
  type SkillImportResult,
  type SkillImportScan,
  type SkillImportScope,
  type SkillImportSelection,
  type SkillImportSourceView,
  type SkillImportStatus,
  diffImportedSkill,
  importSkills,
  normalizeImportedSkill,
  readImportedSkillProvenance,
  scanImportableSkills,
} from './resource/skill-import.js';
export {
  type ExternalApprovalDecision,
  type ExternalApprovalOption,
  type ExternalDriverOpenResult,
  type ExternalDriverSessionHandle,
  type ExternalErrorCode,
  type ExternalEvent,
  type ExternalHarnessDefinition,
  type ExternalHarnessDriver,
  ExternalHarnessError,
  type ExternalInspectResult,
  type ExternalInspectStatus,
  type ExternalTransportKind,
  type ExternalTurnResult,
  SAFE_NATIVE_SESSION_ID_PATTERN,
  isReservedObjectPropertyName,
  isValidNativeSessionId,
} from './external/types.js';
export {
  AGENT_IMPORT_HARNESS_NAMES,
  AGENT_IMPORT_LIMITS,
  AGENT_PROVENANCE_FILE,
  type AgentImportCandidate,
  type AgentImportConflict,
  type AgentImportHarness,
  type AgentImportOptions,
  type AgentImportOutcome,
  type AgentImportResult,
  type AgentImportScan,
  type AgentImportScope,
  type AgentImportSelection,
  type AgentImportStatus,
  type ImportedAgentProvenance,
  convertCodexToml,
  importAgents,
  scanImportableAgents,
  serializeAgentDocument,
} from './resource/agent-import.js';
export {
  REMOTE_SKILL_LIMITS,
  type RemoteSkillInstallOptions,
  type RemoteSkillInstallResult,
  type RemoteSkillProvenance,
  installRemoteSkill,
  parseTarArchive,
  readProvenance,
  resolveRemoteSkillSource,
  uninstallLocalSkill,
} from './resource/skill-remote-install.js';
export {
  type BuildExternalLaunchEnvOptions,
  ENV_VAR_NAME_PATTERN,
  type ExternalLaunchEnvResult,
  FORBIDDEN_EXTERNAL_ENV_KEYS,
  buildExternalLaunchEnv,
  resolveForwardedEnvSecrets,
} from './external/env.js';
export {
  type ExternalCommandUnwrapKind,
  type ExternalProcessCloseResult,
  ExternalProcessSupervisor,
  type ResolveExternalCommandOptions,
  type ResolvedExternalCommand,
  type SpawnExternalProcessOptions,
  getStandardCliFallbackDirs,
  resolveExternalCommand,
} from './external/process.js';
export {
  DEFAULT_EXTERNAL_MAX_FRAME_BYTES,
  type IncomingRpcRequestHandler,
  type JsonRpcRequestId,
  NdjsonChannel,
  type NdjsonChannelOptions,
  type NdjsonRequestOptions,
} from './external/ndjson-channel.js';
export { AcpStdioDriver, type AcpStdioDriverOptions } from './external/drivers/acp/acp-driver.js';
export { ClaudeCliDriver, type ClaudeCliDriverOptions } from './external/drivers/claude-cli.js';
export {
  CodexAppServerDriver,
  type CodexAppServerDriverOptions,
} from './external/drivers/codex-app-server.js';
export {
  PiRpcDriver,
  type PiRpcDriverOptions,
  buildPiLaunchArgs,
  ensurePiApprovalGuardExtension,
} from './external/drivers/pi-rpc.js';
export {
  type AcpHarnessFlavor,
  isAcpAuthRequiredError,
  resolveAcpFlavor,
} from './external/drivers/acp/flavors.js';
export { ExternalTranscriptProjector } from './external/drivers/acp/projector.js';
export {
  type NormalizedAcpInitialize,
  extractAcpChunkText,
  normalizeAcpConfigSummary,
  normalizeAcpInitializeResult,
  normalizeAcpPermissionRequest,
  normalizeAcpPlanUpdate,
  normalizeAcpToolUpdate,
  normalizeAcpUsage,
} from './external/drivers/acp/tolerance.js';
export {
  ACP_REGISTRY_TEMPLATES,
  type AcpRegistryTemplate,
  BUILTIN_EXTERNAL_HARNESSES,
  findBuiltinExternalHarness,
} from './external/presets.js';
export {
  type BuiltinHarnessOverride,
  type CustomExternalHarnessInput,
  EXTERNAL_HARNESSES_FILE_NAME,
  EXTERNAL_STATE_DIR_NAME,
  type ExternalHarnessesConfigFile,
  type ResolvedExternalHarnessEntry,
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
export {
  EXTERNAL_SESSIONS_FILE_NAME,
  EXTERNAL_SNAPSHOTS_DIR_NAME,
  type ExternalSessionArchive,
  type ExternalSessionRecord,
  ExternalSessionRegistry,
  MAX_EXTERNAL_ARCHIVE_BYTES,
  MAX_EXTERNAL_ARCHIVE_MESSAGES,
  MAX_RETAINED_EXTERNAL_SESSIONS,
} from './external/registry.js';
export {
  ExternalSessionService,
  type ExternalSessionServiceOptions,
  MAX_ACTIVE_EXTERNAL_PROCESSES,
} from './external/service.js';
export {
  type DelegateExternalDeps,
  type DelegateExternalInput,
  type DelegateExternalResult,
  createDelegateExternalTool,
} from './external/delegate-tool.js';
export {
  ACP_MAX_SESSIONS,
  type AcpAgentSession,
  type AcpMcpServer,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpPromptContent,
  type AcpPromptImage,
  AcpServer,
  type AcpServerOptions,
  type AcpSessionFactory,
  type AcpSessionUpdate,
  type AcpStopReason,
  validateAcpMcpServers,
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
  type CapturePostTurnInput,
  type CapturePreTurnInput,
  type CapturePreTurnResult,
  type CheckpointAvailability,
  type CheckpointChangedFile,
  type CheckpointDiffInput,
  type CheckpointDiffResult,
  type CheckpointErrorCode,
  type CheckpointFileDiff,
  type CheckpointRecord,
  type CheckpointServiceOptions,
  type ListCheckpointsInput,
  type PruneCheckpointsInput,
  type PruneCheckpointsResult,
  type RestoreCheckpointInput,
  type RestoreCheckpointResult,
  type RunGitOptions,
  type RunGitResult,
  truncateUtf8Safe,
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
export {
  type CollaborationReviewService,
  type CollaborationTarget,
  v0116HostApi,
} from './v0116-exports.js';
export { TeamRuntime, v0117HostApi } from './v0117-exports.js';
export { attachProjectTools } from './session-capabilities.js';
