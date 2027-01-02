import { z } from 'zod';
import { botResult } from '../bots-contracts.js';
import {
  DesktopPreferencesSchema,
  InspectionSchema,
  RuntimeSnapshotSchema,
} from '../observations.js';
import { swarmResponse } from '../swarm-contracts.js';
import { teamResult } from '../teams-contracts.js';
import { V0118_RESULT_SCHEMAS } from './browser-steer.js';
import { V0115_RESULTS } from './channels-privacy.js';
import { V019_RESULTS } from './cron-sandbox.js';
import { V0116_RESULTS } from './cross-project-collab.js';
import {
  externalHarness,
  externalProbe,
  externalQuotaResult,
  externalSession,
  externalSnapshot,
  externalTemplate,
  terminalSessionSnapshot,
  terminalShellOption,
} from './external-terminal.js';
import {
  ContextInspectionSchema,
  DiagnosticBundleSchema,
  LogEventSchema,
  LogStatsSchema,
  gitBranches,
} from './observability.js';
import type { Method } from './params.js';
import {
  type approval,
  checkpointItem,
  evidence,
  fileDiffItem,
  historyList,
  hooksSnapshotSchema,
  mergePreview,
  opened,
  permissionRulesSnapshotSchema,
  runReceipt,
  worktreeStatus,
  worktreeSummary,
} from './presentation.js';
import {
  empty,
  id,
  imageAttachmentSchema,
  message,
  profile,
  publicProfile,
  session,
  settings,
  text,
  usage,
  workspace,
} from './primitives.js';
import { projectView } from './project-boards.js';
import {
  agentImportResult,
  agentImportScan,
  agentInspect,
  agentsSnapshot,
  insightsSnapshot,
  mcpImportResult,
  mcpImportScan,
  mcpSnapshot,
  memoryFileContent,
  memoryState,
  memoryWriteResult,
  pluginsSnapshot,
  remoteSkillInstallResult,
  remoteSkillUninstallResult,
  remoteSkillUpdateResult,
  skillImportResult,
  skillImportScan,
  skillsSnapshot,
  updateCheckResult,
  updateDownloadResult,
} from './resources.js';
import {
  V0114_RESULTS,
  archivedSessionPreviewSchema as archivedSessionPreview,
} from './workbench-review.js';

export const RESULTS = {
  ...V019_RESULTS,
  'app.checkUpdate': updateCheckResult,
  'app.downloadUpdate': updateDownloadResult,
  'app.cancelUpdateDownload': empty,
  'app.getInfo': z
    .object({
      name: text,
      version: text,
      testBuild: z.boolean(),
      hostInstanceId: id,
      controlEpoch: z.number(),
      platform: text,
      runtimes: z.object({ electron: text, node: text, chrome: text }).strict(),
      notifications: z.boolean(),
      tray: z.boolean(),
    })
    .strict(),
  'app.requestQuit': empty,
  'app.reconnect': empty,
  'app.reload': empty,
  'app.openExternal': empty,
  ...V0114_RESULTS,
  ...V0115_RESULTS,
  ...V0116_RESULTS,
  ...V0118_RESULT_SCHEMAS,
  'project.tools': projectView,
  'bots.workbench': botResult,
  'teams.workbench': teamResult,
  'preferences.read': DesktopPreferencesSchema,
  'preferences.update': empty,
  'workspace.openDefault': workspace,
  'workspace.pick': workspace.nullable(),
  'workspace.addProject': workspace,
  'workspace.openRecent': workspace,
  'workspace.confirmTrust': workspace,
  'settings.read': settings,
  /** 保存后回读的落盘结果，页面用它刷新选中项，不必再发一次 settings.read。 */
  'settings.saveProfile': z.object({ profile: publicProfile }).strict(),
  /** 批量保存后回读的受影响模型列表与变更统计。 */
  'settings.saveProfiles': z
    .object({
      profiles: z.array(publicProfile),
      addedCount: z.number().int().min(0),
      enabledCount: z.number().int().min(0),
      disabledCount: z.number().int().min(0),
    })
    .strict(),
  /** 端点返回的模型 id 清单；条目数与长度由 host 设上限，只用于页面选择，不落盘。 */
  'settings.listModels': z.object({ models: z.array(text).max(500) }).strict(),
  'settings.setDefault': empty,
  'settings.setPermissionMode': empty,
  'settings.setEnabled': empty,
  'settings.deleteProfile': empty,
  /** ok=false 时 message 已是可展示的中文短句，页面直接渲染。 */
  'settings.testProfile': z.object({ ok: z.boolean(), message: text }).strict(),
  'settings.setRouting': empty,
  'resources.readMcp': mcpSnapshot,
  'resources.saveMcpServer': mcpSnapshot,
  'resources.deleteMcpServer': mcpSnapshot,
  'resources.toggleMcpServer': mcpSnapshot,
  'resources.approveMcpServer': mcpSnapshot,
  'resources.revokeMcpServer': mcpSnapshot,
  'resources.inspectMcpImport': mcpImportScan,
  'resources.importMcp': mcpImportResult,
  'resources.readSkills': skillsSnapshot,
  'resources.setSkillsEnabled': skillsSnapshot,
  'resources.setSkillDisabled': skillsSnapshot,
  'resources.inspectSkills': skillImportScan,
  'resources.importSkills': skillImportResult,
  'resources.installRemoteSkill': remoteSkillInstallResult,
  'resources.updateRemoteSkill': remoteSkillUpdateResult,
  'resources.uninstallRemoteSkill': remoteSkillUninstallResult,
  'resources.readPlugins': pluginsSnapshot,
  'resources.togglePlugin': pluginsSnapshot,
  'resources.approveProjectPlugin': pluginsSnapshot,
  'resources.readAgents': agentsSnapshot,
  'resources.inspectAgent': agentInspect,
  'resources.scanAgentImports': agentImportScan,
  'resources.importAgents': agentImportResult,
  'memory.state': memoryState,
  'memory.write': memoryWriteResult,
  'memory.read': memoryFileContent,
  'insights.snapshot': insightsSnapshot,
  'insights.rebuild': insightsSnapshot,
  'session.list': historyList,
  'session.archived': historyList,
  'session.readArchived': archivedSessionPreview,
  'session.runtimeSubscribe': RuntimeSnapshotSchema,
  'session.runtimeUnsubscribe': empty,
  'session.inspect': InspectionSchema,
  'session.create': opened,
  'session.open': opened,
  'session.close': empty,
  'session.archive': empty,
  'session.restore': empty,
  'session.delete': empty,
  'session.configure': opened.shape.configuration,
  'session.rename': empty,
  'session.pin': empty,
  'session.evidence': evidence,
  'session.contextInspect': ContextInspectionSchema,
  'session.branchWithSummary': z.object({ branchId: id, summary: text }).strict(),
  'session.answerQuestion': z.object({ resolved: z.literal(true) }).strict(),
  'run.start': runReceipt,
  'media.stageBlob': imageAttachmentSchema,
  'media.stageBlobChunk': z
    .object({
      done: z.boolean(),
      attachment: imageAttachmentSchema.optional(),
    })
    .strict(),
  'media.stageWorkspaceFile': imageAttachmentSchema,
  'media.readBlobDataUrl': z
    .object({
      dataUrl: z.string().nullable(),
      totalChunks: z.number().int().min(1).optional(),
      chunk: z.string().optional(),
    })
    .strict(),
  'run.regenerate': runReceipt,
  'run.cancel': runReceipt,
  'run.status': runReceipt.nullable(),
  'approval.reply': empty,
  'run.swarm': swarmResponse,
  'run.command': z.object({ handled: z.boolean(), feedback: z.array(text).max(500) }).strict(),
  'run.commandList': z
    .object({
      commands: z
        .array(
          z
            .object({
              name: z.string().min(1).max(64),
              usage: text,
              description: text,
              interactionLevel: z.enum(['none', 'select', 'question', 'secret']),
            })
            .strict(),
        )
        .max(200),
    })
    .strict(),
  'interaction.reply': empty,
  /**
   * 会话技能目录的有界投影：只含补全面板需要的名称/描述/来源，
   * description 由宿主截断到 256 字符（契约上限放宽留余量）；超限置 truncated。
   */
  'run.skillCatalog': z
    .object({
      /**
       * 会话目录里是否存在技能条目（含不可调用项）；false 表示一个技能都没装。
       * installed 为 true 而 skills 为空 = 有技能但全部被禁用或不可调用，
       * 面板据此展示「已禁用」提示而不是把空目录误报成关闭。
       */
      installed: z.boolean(),
      skills: z
        .array(
          z
            .object({
              name: z.string().min(1).max(64),
              description: z.string().max(300),
              scope: z.enum(['global', 'project', 'builtin']),
            })
            .strict(),
        )
        .max(500),
      truncated: z.boolean(),
    })
    .strict(),
  'workspace.listFiles': z
    .object({
      files: z.array(text).max(5000),
      /** 超出深度/条目预算时截断；页面在补全面板明示「未列全」。 */
      truncated: z.boolean(),
    })
    .strict(),
  'workspace.readFile': z
    .object({
      path: text,
      content: text,
      byteLength: z.number().int().nonnegative(),
      truncated: z.boolean(),
      binary: z.boolean(),
      language: text,
    })
    .strict(),
  'checkpoint.list': z.object({ items: z.array(checkpointItem).max(10_000) }).strict(),
  'checkpoint.diff': z
    .object({
      available: z.boolean(),
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
      truncated: z.boolean(),
      files: z.array(fileDiffItem).max(10_000),
    })
    .strict(),
  'checkpoint.restore': z
    .object({
      status: z.enum(['restored', 'conflict', 'noop']),
      restoredFiles: z.array(text).max(100_000),
      deletedFiles: z.array(text).max(100_000),
      conflicts: z.array(text).max(100_000),
    })
    .strict(),
  'worktree.list': gitBranches
    .partial({ branches: true })
    .extend({ items: z.array(worktreeSummary).max(1000) })
    .strict(),
  'worktree.checkout': gitBranches,
  'worktree.create': worktreeSummary,
  'worktree.status': worktreeStatus,
  'worktree.diff': z
    .object({
      id,
      branch: text,
      baseCommit: id,
      headCommit: id,
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
      truncated: z.boolean(),
      files: z.array(fileDiffItem).max(10_000),
    })
    .strict(),
  'worktree.previewMerge': mergePreview,
  'worktree.applyMerge': z
    .object({
      status: z.enum(['merged', 'conflict']),
      mergedCommit: id.optional(),
      targetBranch: text.optional(),
      conflictedFiles: z.array(text).max(100_000),
    })
    .strict(),
  'worktree.remove': z
    .object({
      removed: z.boolean(),
      reason: z.enum(['dirty', 'unmerged_commits', 'at_risk_ignored_files']).optional(),
      details: z.array(text).max(100_000),
    })
    .strict(),
  'terminal.listShells': z
    .object({
      shells: z.array(terminalShellOption).max(32),
      activeTerminalsCount: z.number().int().nonnegative(),
    })
    .strict(),
  'terminal.ensure': terminalSessionSnapshot,
  'terminal.create': terminalSessionSnapshot,
  'terminal.write': empty,
  'terminal.resize': empty,
  'terminal.clear': empty,
  'terminal.close': terminalSessionSnapshot,
  'external.harnesses': z
    .object({
      harnesses: z.array(externalHarness).max(200),
      templates: z.array(externalTemplate).max(200),
    })
    .strict(),
  'external.saveHarness': z.object({ harnesses: z.array(externalHarness).max(200) }).strict(),
  'external.resetHarness': z.object({ harnesses: z.array(externalHarness).max(200) }).strict(),
  'external.toggleHarness': z.object({ harnesses: z.array(externalHarness).max(200) }).strict(),
  'external.deleteHarness': z.object({ harnesses: z.array(externalHarness).max(200) }).strict(),
  'external.testHarness': externalProbe,
  'external.quota': externalQuotaResult,
  'external.list': z.object({ items: z.array(externalSession).max(100) }).strict(),
  'external.open': externalSnapshot,
  'external.snapshot': externalSnapshot,
  'external.subscribe': externalSnapshot,
  'external.unsubscribe': empty,
  'external.prompt': externalSnapshot,
  'external.setConfig': externalSnapshot,
  'external.approve': empty,
  'external.cancel': empty,
  'external.close': empty,
  'external.archived': z.object({ items: z.array(externalSession).max(100) }).strict(),
  'external.delete': z.object({ deleted: z.boolean() }).strict(),
  'presentation.subscribe': empty,
  'presentation.unsubscribe': empty,
  'presentation.resync': empty,
  'presentation.installed': empty,
  'diagnostics.queryLogs': z.array(LogEventSchema).max(200),
  'diagnostics.getLogStats': LogStatsSchema,
  'diagnostics.openLogsDir': z.object({ opened: z.boolean() }).strict(),
  'diagnostics.exportBundle': z
    .object({
      saved: z.boolean(),
      bundle: DiagnosticBundleSchema,
    })
    .strict(),
  'diagnostics.reportClientError': empty,
  'diagnostics.buildBundle': DiagnosticBundleSchema,
  'diagnostics.recordMainEvent': empty,
  'permissions.list': permissionRulesSnapshotSchema,
  'permissions.upsert': permissionRulesSnapshotSchema,
  'permissions.remove': permissionRulesSnapshotSchema,
  'permissions.approveProject': permissionRulesSnapshotSchema,
  'hooks.list': hooksSnapshotSchema,
  'hooks.toggle': hooksSnapshotSchema,
  'hooks.approveProject': hooksSnapshotSchema,
} as const;
/** 公开回复类型，与具体方法的结果 schema 保持一致。 */
export type Output<M extends Method> = z.infer<(typeof RESULTS)[M]>;
/** 当前登记空间的公共身份；不得由页面自行构造或复用旧 Host 身份。 */
export type Workspace = z.infer<typeof workspace>;
/** 审批显示 DTO；原始受控调用身份仅由 Host 持有。 */
export type Approval = z.infer<typeof approval>;
/** 独立运行状态不携带正文，输出拥塞时仍可查询和停止。 */
export type RunReceipt = z.infer<typeof runReceipt>;
