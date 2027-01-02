import { z } from 'zod';
import { workspaceSortSchema } from '../observations.js';
import { worktreeSummary } from './presentation.js';
import { diffSummary, id, message, notice, result, text, theme, todos } from './primitives.js';

export const externalTransport = z.enum(['acp', 'claude-cli', 'codex-app-server', 'pi-rpc']);
export const externalSessionStatus = z.enum([
  'starting',
  'idle',
  'running',
  'waiting_approval',
  'cancelling',
  'ended',
  'failed',
]);
export const externalConfigCategory = z.enum(['model', 'mode', 'thought_level']);
export const externalConfigChoice = z
  .object({
    value: z.string().min(1).max(256),
    name: text,
    description: text.optional(),
    group: text.optional(),
    supportedThoughtLevels: z.array(z.string().min(1).max(64)).max(32).optional(),
    defaultThoughtLevel: z.string().min(1).max(64).optional(),
  })
  .strict();
export const externalConfigOption = z
  .object({
    id: z.string().min(1).max(128),
    name: text,
    category: externalConfigCategory,
    currentValue: z.string().min(1).max(256).optional(),
    options: z.array(externalConfigChoice).max(200),
  })
  .strict();
export const externalProbe = z
  .object({
    available: z.boolean(),
    status: z.enum([
      'ready',
      'auth_unverified',
      'needs_login',
      'not_installed',
      'invalid_shim',
      'handshake_failed',
    ]),
    agentName: text.optional(),
    version: text.optional(),
    loadSupported: z.boolean(),
    reason: text.optional(),
    loginHint: text.optional(),
    installHint: text.optional(),
    configOptions: z.array(externalConfigOption).max(16).optional(),
  })
  .strict();
export const externalHarness = z
  .object({
    id,
    name: text,
    transport: externalTransport,
    command: text,
    args: z.array(text).max(128),
    envFrom: z.array(id).max(64),
    builtin: z.boolean(),
    registryId: id.optional(),
    hasOverride: z.boolean(),
    enabled: z.boolean(),
    /** 是否允许被 `delegate_external` 程序化派发；内置 antigravity 固定 false。 */
    allowProgrammaticDispatch: z.boolean().optional(),
    /** 是否已通过无工具受限隔离门禁，可作为自动审查者；未验证驱动一律 false。 */
    restrictedReview: z.boolean().optional(),
    restrictedReviewReason: text.optional(),
    quotaSupported: z.boolean().optional(),
    probe: externalProbe.optional(),
    cachedConfigOptions: z.array(externalConfigOption).max(16).optional(),
    cachedConfigUpdatedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export const quotaWindow = z
  .object({
    id,
    period: z.enum(['five-hour', 'weekly', 'monthly', 'other']),
    label: z.string().max(128).optional(),
    state: z.enum(['available', 'disabled']),
    remainingPercent: z.number().min(0).max(100).optional(),
    resetsAt: z.number().int().nonnegative().max(8_640_000_000_000_000).optional(),
  })
  .strict();
export const quotaGroup = z
  .object({
    id,
    label: z.string().max(128),
    scope: z.enum(['account', 'model-group', 'model']),
    modelPrefixes: z.array(id).max(64).optional(),
    windows: z.array(quotaWindow).max(16),
  })
  .strict();
export const externalQuotaResult = z.union([
  z
    .object({
      status: z.literal('ok'),
      snapshot: z
        .object({
          observedAt: z.number().int().nonnegative().max(8_640_000_000_000_000),
          refreshable: z.boolean(),
          groups: z.array(quotaGroup).min(1).max(32),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      status: z.enum(['unsupported', 'login_required', 'unavailable', 'failed']),
    })
    .strict(),
]);
/** 浏览器可消费的额度快照或安全失败状态，由桌面 IPC 校验后交给输入框。 */
export type DesktopQuotaResult = z.infer<typeof externalQuotaResult>;
/** 单组可见额度；同组模型共用各窗口，缺省百分比表示未上报。 */
export type DesktopQuotaGroup = z.infer<typeof quotaGroup>;
export const externalTemplate = z
  .object({
    registryId: id,
    name: text,
    description: text,
    command: text,
    args: z.array(text).max(128),
    envFrom: z.array(id).max(64).optional(),
    installHint: text,
    loginHint: text.optional(),
    website: text.optional(),
  })
  .strict();
export const externalSession = z
  .object({
    id,
    harnessId: id,
    harnessName: text,
    transport: externalTransport,
    workspaceRoot: text,
    title: text,
    customTitle: z.boolean().optional(),
    status: externalSessionStatus,
    resumable: z.boolean(),
    canContinue: z.boolean(),
    hasArchive: z.boolean(),
    pendingApprovalCount: z.number().int().nonnegative(),
    modelLabel: text.optional(),
    modeLabel: text.optional(),
    thoughtLevelLabel: text.optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    lastError: text.optional(),
    worktree: worktreeSummary.optional(),
    diffSummary: diffSummary.optional(),
    collaborationRunId: id.optional(),
  })
  .strict();
export const externalApproval = z
  .object({
    approvalId: id,
    sessionId: id,
    toolCallId: id,
    toolTitle: text,
    target: text.optional(),
    warning: text.optional(),
    options: z
      .array(z.object({ optionId: id, label: text, kind: text }).strict())
      .min(1)
      .max(32),
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
export const externalSnapshot = z
  .object({
    session: externalSession,
    sequence: z.number().int().nonnegative(),
    truncatedArchive: z.boolean().optional(),
    messages: z.array(message),
    operation: z
      .object({
        id,
        phase: z.enum(['idle', 'running', 'cancelling', 'settling']),
        result: result.optional(),
      })
      .strict()
      .optional(),
    approvals: z.array(externalApproval),
    plan: todos.optional(),
    notices: z.array(notice),
    configOptions: z.array(externalConfigOption).max(16).optional(),
    worktree: worktreeSummary.optional(),
    diffSummary: diffSummary.optional(),
    collaborationRunId: id.optional(),
  })
  .strict();

export const terminalShellOption = z
  .object({
    id,
    label: text,
  })
  .strict();

export const terminalInstance = z
  .object({
    id,
    title: text,
    cwdLabel: text,
    shell: text,
    status: z.enum(['starting', 'running', 'exited', 'unavailable']),
    exitCode: z.number().int().nullable().optional(),
    replayBuffer: text,
    unavailableReason: text.optional(),
  })
  .strict();

export const terminalSessionSnapshot = z
  .object({
    terminals: z.array(terminalInstance).max(8),
    activeTerminalId: id.optional(),
    shells: z.array(terminalShellOption).max(32),
    unavailableReason: text.optional(),
  })
  .strict();

export const localePreference = z.enum(['system', 'zh-CN', 'en']);
export const resolvedLocale = z.enum(['zh-CN', 'en']);
export const preferredShell = z.enum([
  'auto',
  'pwsh',
  'powershell',
  'cmd',
  'git-bash',
  'zsh',
  'bash',
  'fish',
  'sh',
]);
export const typographyPreferences = z
  .object({
    uiFontFamily: z.string().min(1).max(120),
    codeFontFamily: z.string().min(1).max(120),
    chatFontSize: z.number().int().min(13).max(18),
    terminalFontSize: z.number().int().min(11).max(18),
    codeLigatures: z.boolean(),
  })
  .strict();
export const generalPreferences = z
  .object({
    timeFormat: z.enum(['system', 'relative', '24h', '12h']),
    sendShortcut: z.enum(['enter', 'mod-enter']),
    codeWordWrap: z.boolean(),
    desktopNotifications: z.boolean(),
    preferredShell,
    workspaceSort: workspaceSortSchema.optional(),
  })
  .strict();
export const confirmationPreferences = z
  .object({
    deleteSession: z.boolean(),
    archiveSession: z.boolean(),
    closeActiveTerminal: z.boolean(),
  })
  .strict();
export const preferencesPatch = z
  .object({
    theme: theme.optional(),
    locale: localePreference.optional(),
    typography: typographyPreferences.partial().optional(),
    general: generalPreferences.partial().optional(),
    confirmations: confirmationPreferences.partial().optional(),
    resetGeneral: z.boolean().optional(),
  })
  .strict();
