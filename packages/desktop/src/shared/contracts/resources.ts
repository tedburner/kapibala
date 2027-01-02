import { z } from 'zod';
import { id, text } from './primitives.js';

export const resourceProvenance = z
  .object({
    scope: z.enum(['project', 'global', 'builtin']),
    origin: z.enum(['kapibala', 'agents', 'plugin', 'builtin']),
    resourceId: text.optional(),
    sourcePath: text.optional(),
  })
  .strict();

/** 面板诊断条目；message 已过脱敏管道，不得携带密钥原文。 */
export const mcpDiagnostic = z
  .object({
    severity: z.enum(['error', 'warning', 'info']),
    code: text,
    serverName: text.optional(),
    message: text,
  })
  .strict();
/** 批准状态只含结论与时间戳，绝不携带配置值或密钥。 */
export const mcpApproval = z
  .object({
    approved: z.boolean(),
    /** 最近一次批准时间；配置变化后仍保留，用于提示「批准已过期」。 */
    approvedAt: text.optional(),
  })
  .strict();
export const mcpServer = z
  .object({
    name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    source: z.enum(['global', 'project']),
    type: z.enum(['stdio', 'http', 'disabled']),
    /** 目标摘要（命令行或 URL），已脱敏；env/headers 只报存在性不报值。 */
    target: text,
    /**
     * 编辑回填面：未脱敏的原始 command/args/url。目标串内嵌密钥（触发脱敏）时缺省，
     * 页面须转 keepTransport 编辑——禁止拿脱敏摘要回写传输字段。
     */
    edit: z
      .object({
        command: text.optional(),
        args: z.array(text).max(64).optional(),
        url: text.optional(),
      })
      .strict()
      .optional(),
    hasSecretSurface: z.boolean(),
    enabled: z.boolean(),
    required: z.boolean(),
    /**
     * 逐服务器启动批准状态；只对进入批准条目表的 server 下发。
     * 未信任项目的声明不启动，因此不提供批准态，页面据此显示为不可操作。
     */
    approval: mcpApproval.optional(),
    /** 资源来源层与插件归属。 */
    provenance: resourceProvenance.optional(),
    /** 非 `.kapibala/mcp.json` 来源（如 `.agents` 或插件贡献）在面板内为只读。 */
    readOnly: z.boolean().optional(),
    diagnostics: z.array(mcpDiagnostic).max(64),
  })
  .strict();
export const mcpSnapshot = z
  .object({
    projectTrusted: z.boolean(),
    servers: z.array(mcpServer).max(200),
    diagnostics: z.array(mcpDiagnostic).max(200),
  })
  .strict();
/** 外部 Harness 名单与宿主导入服务一致；新增来源必须两侧同步。 */
export const mcpImportHarness = z.enum(['claude-desktop', 'claude-code', 'cursor']);
/**
 * 导入候选的安全投影：宿主原对象还带完整 `config`（含 env / headers 值）与摘要，
 * 这些字段留在宿主进程，绝不进入 renderer。
 */
export const mcpImportCandidate = z
  .object({
    harness: mcpImportHarness,
    name: z.string().min(1).max(256),
    /** 来源文件绝对路径；执行导入时按它做 TOCTOU 比对。 */
    sourceRef: text,
    origin: z.enum(['global', 'project']),
    transport: z.enum(['stdio', 'http']),
    /** 目标摘要（命令行或端点 URL），已脱敏。 */
    target: text,
    hasSecretSurface: z.boolean(),
    strippedFields: z.array(text).max(64),
    /** 名称不合法时的原因；非空表示导入必然失败。 */
    nameProblem: text.optional(),
    conflict: z.enum(['none', 'exists-enabled', 'exists-disabled']),
    previouslyImported: z
      .object({
        installedAt: text,
        installedDigest: text,
        sourceUnchanged: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const mcpImportScan = z
  .object({
    sources: z
      .array(
        z
          .object({
            harness: mcpImportHarness,
            label: text,
            files: z
              .array(
                z
                  .object({
                    path: text,
                    origin: z.enum(['global', 'project']),
                    readable: z.boolean(),
                    servers: z.number().int().nonnegative(),
                  })
                  .strict(),
              )
              .max(8),
            candidates: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(8),
    candidates: z.array(mcpImportCandidate).max(400),
    diagnostics: z.array(mcpDiagnostic).max(4000),
  })
  .strict();
export const mcpImportOutcome = z
  .object({
    harness: text,
    name: text,
    status: z.enum(['imported', 'unchanged', 'skipped-conflict', 'failed']),
    sourceRef: text.optional(),
    targetPath: text.optional(),
    message: text.optional(),
    strippedFields: z.array(text).max(64).optional(),
  })
  .strict();
export const mcpImportResult = z
  .object({
    scope: z.enum(['global', 'project']),
    items: z.array(mcpImportOutcome).max(400),
    imported: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    skippedConflict: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    diagnostics: z.array(mcpDiagnostic).max(4000),
  })
  .strict();
export const skillSummary = z
  .object({
    name: z.string().min(1).max(128),
    scope: z.enum(['global', 'project', 'builtin']),
    available: z.boolean(),
    unavailableReason: text.optional(),
    userInvocable: z.boolean(),
    disabled: z.boolean(),
    description: text,
    sourceRoot: text,
    filePath: text,
    provenance: resourceProvenance.optional(),
    remote: z
      .object({
        source: text,
        installedAt: text,
        archiveDigest: text,
        ref: text.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const skillsSnapshot = z
  .object({
    enabled: z.boolean(),
    skills: z.array(skillSummary).max(5000),
    diagnostics: z
      .array(
        z
          .object({
            code: text,
            level: z.enum(['warn', 'error']),
            path: text,
            message: text,
          })
          .strict(),
      )
      .max(2000),
  })
  .strict();
export const skillDiagnostic = z
  .object({ code: text, level: z.enum(['warn', 'error']), path: text, message: text })
  .strict();
/** 外部 Harness 名单与宿主导入服务一致；新增来源必须两侧同步。 */
export const skillHarness = z.enum(['claude-code', 'codex', 'cursor', 'opencode']);
export const pluginDiagnostic = z
  .object({
    severity: z.enum(['info', 'warn', 'error']),
    code: text,
    pluginId: text.optional(),
    message: text,
    pathDigest: text.optional(),
  })
  .strict();
export const pluginSummary = z
  .object({
    id: text,
    name: text,
    version: text.optional(),
    description: text.optional(),
    author: text.optional(),
    provenance: resourceProvenance,
    digest: text,
    enabled: z.boolean(),
    trusted: z.boolean(),
    approved: z.boolean(),
    active: z.boolean(),
    skillCount: z.number().int().nonnegative(),
    agentCount: z.number().int().nonnegative(),
    mcpCount: z.number().int().nonnegative(),
    strippedExecutableFields: z.array(text).max(64),
    diagnostics: z.array(pluginDiagnostic).max(100),
  })
  .strict();
export const pluginsSnapshot = z
  .object({
    projectTrusted: z.boolean(),
    summaries: z.array(pluginSummary).max(200),
    diagnostics: z.array(pluginDiagnostic).max(500),
  })
  .strict();
export const agentDiagnostic = z
  .object({
    code: text,
    level: z.enum(['warn', 'error']),
    message: text,
  })
  .strict();
export const customAgent = z
  .object({
    name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    description: text,
    mode: z.enum(['subagent', 'primary', 'all']),
    role: text,
    model: text.optional(),
    effort: text.optional(),
    tools: z.array(text).max(128).optional(),
    disallowedTools: z.array(text).max(128).optional(),
    skills: z.array(text).max(128).optional(),
    scope: z.enum(['project', 'global']),
    origin: z.enum(['kapibala', 'agents', 'plugin']),
    available: z.boolean(),
    unavailableReason: text.optional(),
    diagnostics: z.array(agentDiagnostic).max(100),
  })
  .strict();
export const agentsSnapshot = z
  .object({
    projectTrusted: z.boolean(),
    agents: z.array(customAgent).max(500),
    diagnostics: z.array(agentDiagnostic).max(500),
  })
  .strict();
export const agentInspect = z
  .object({
    agent: customAgent,
    instructionsPreview: text.optional(),
  })
  .strict();
export const agentImportCandidate = z
  .object({
    harness: z.enum(['claude-code', 'codex', 'opencode']),
    name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    description: text,
    mode: text,
    origin: z.enum(['global', 'project']),
    files: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    strippedFields: z.array(text).max(64),
    conflict: z.enum(['none', 'exists']),
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
    unpublished: text.optional(),
  })
  .strict();
export const agentImportScan = z
  .object({
    scope: z.enum(['global', 'project']),
    candidates: z.array(agentImportCandidate).max(256),
    diagnostics: z.array(agentDiagnostic).max(500),
    partial: z.boolean(),
  })
  .strict();
export const agentImportResult = z
  .object({
    scope: z.enum(['global', 'project']),
    items: z
      .array(
        z
          .object({
            harness: text,
            name: text,
            status: text,
            message: text.optional(),
            strippedFields: z.array(text).max(64).optional(),
          })
          .strict(),
      )
      .max(256),
    imported: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    skippedConflict: z.number().int().nonnegative(),
    skippedLimit: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  })
  .strict();
/** 记忆目录内单个文件水位；只回传相对文件名与统计，绝不暴露用户主目录绝对路径。 */
export const memoryFile = z
  .object({
    path: text,
    bytes: z.number().int().nonnegative(),
    lines: z.number().int().nonnegative(),
  })
  .strict();
/** `MEMORY.md` 读取快照；`content` 已按 200 行 / 25 KB 注入预算截断，超限由 `truncated` 标记。 */
export const memoryState = z
  .object({
    path: text,
    content: text,
    bytes: z.number().int().nonnegative(),
    lines: z.number().int().nonnegative(),
    truncated: z.boolean(),
    exists: z.boolean(),
    maxLines: z.number().int().positive(),
    maxBytes: z.number().int().positive(),
    files: z.array(memoryFile).max(5000),
  })
  .strict();
/** 写入/删除结果；删除成功时 bytes/lines 归零，页面据此刷新水位与列表。 */
export const memoryWriteResult = z
  .object({
    path: text,
    bytes: z.number().int().nonnegative(),
    lines: z.number().int().nonnegative(),
    deleted: z.boolean(),
  })
  .strict();
/** 单个主题笔记正文快照；宿主已按 64 KiB 读取上限裁剪，页面只做编辑展示。 */
export const memoryFileContent = z
  .object({
    path: text,
    content: text,
    bytes: z.number().int().nonnegative(),
    lines: z.number().int().nonnegative(),
    truncated: z.boolean(),
  })
  .strict();
/** 洞察热力单日格；无活动的日期由宿主补齐为 0，页面无需自行补洞。 */
export const insightsDay = z
  .object({
    date: text,
    tokens: z.number().int().nonnegative(),
    costMicrosByCurrency: z.record(z.string(), z.number().int().nonnegative()),
    sessions: z.number().int().nonnegative(),
  })
  .strict();
/** 7/30 天洞察快照；费用按币种分账，`cacheHitRate` 与 `successRate` 均为 0..1 比例。 */
export const insightsSnapshot = z
  .object({
    days: z.number().int().min(1).max(90),
    from: text,
    to: text,
    heatmap: z.array(insightsDay).max(90),
    totals: z
      .object({
        tokens: z.number().int().nonnegative(),
        promptTokens: z.number().int().nonnegative(),
        completionTokens: z.number().int().nonnegative(),
        sessions: z.number().int().nonnegative(),
        subagents: z.number().int().nonnegative(),
      })
      .strict(),
    cacheHitRate: z.number().min(0).max(1),
    costMicrosByCurrency: z.record(z.string(), z.number().int().nonnegative()),
    models: z
      .array(
        z
          .object({
            modelId: text,
            tokens: z.number().int().nonnegative(),
            calls: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(2000),
    tools: z
      .array(
        z
          .object({
            name: text,
            calls: z.number().int().nonnegative(),
            successes: z.number().int().nonnegative(),
            successRate: z.number().min(0).max(1),
          })
          .strict(),
      )
      .max(5000),
    rebuiltAt: z.number().int().nonnegative(),
  })
  .strict();
export const skillImportCandidate = z
  .object({
    harness: skillHarness,
    name: z.string().min(1).max(128),
    directoryName: z.string().min(1).max(256),
    description: text,
    sourceRef: text,
    origin: z.enum(['global', 'project']),
    files: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    hasScripts: z.boolean(),
    strippedFields: z.array(text).max(64),
    conflict: z.enum(['none', 'exists-enabled', 'exists-disabled']),
    unpublished: text.optional(),
    previouslyImported: z
      .object({
        installedAt: text,
        installedDigest: text,
        sourceUnchanged: z.boolean(),
        changedFiles: z.array(text).max(4096),
      })
      .strict()
      .optional(),
  })
  .strict();
export const skillImportScan = z
  .object({
    sources: z
      .array(
        z
          .object({
            harness: skillHarness,
            label: text,
            roots: z
              .array(
                z
                  .object({
                    path: text,
                    scope: z.enum(['global', 'project']),
                    readable: z.boolean(),
                  })
                  .strict(),
              )
              .max(8),
            candidates: z.number().int().nonnegative(),
            partial: z.boolean(),
            truncated: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(8),
    candidates: z.array(skillImportCandidate).max(4000),
    diagnostics: z.array(skillDiagnostic).max(4000),
    partial: z.boolean(),
  })
  .strict();
export const skillImportOutcome = z
  .object({
    harness: text,
    name: text,
    status: z.enum(['imported', 'unchanged', 'skipped-conflict', 'skipped-limit', 'failed']),
    sourceRef: text.optional(),
    targetPath: text.optional(),
    message: text.optional(),
    strippedFields: z.array(text).max(64).optional(),
  })
  .strict();
export const skillImportResult = z
  .object({
    scope: z.enum(['global', 'project']),
    items: z.array(skillImportOutcome).max(1000),
    imported: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    skippedConflict: z.number().int().nonnegative(),
    skippedLimit: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    truncated: z.number().int().nonnegative(),
    diagnostics: z.array(skillDiagnostic).max(4000),
  })
  .strict();
/** 远程安装/更新结果：`unchanged` 表示归档摘要与已装版本一致。 */
export const remoteSkillInstallResult = z
  .object({
    status: z.enum(['installed', 'unchanged', 'skipped-conflict']),
    skillName: text,
    fileCount: z.number().int().nonnegative(),
    message: text.optional(),
  })
  .strict();
export const remoteSkillUninstallResult = z.object({ removed: z.boolean() }).strict();
/** 批量远程更新结果：只统计成功/未变化/跳过与失败技能名，不回传归档正文。 */
export const remoteSkillUpdateResult = z
  .object({
    updated: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    failures: z.array(text).max(50),
  })
  .strict();

/**
 * 更新检查结果：只携带判断结论与资产地址，不含下载内容。
 * `unknown` 表示网络或响应异常，页面静默降级，不阻断使用。
 */
export const updateCheckResult = z
  .object({
    status: z.enum(['update-available', 'up-to-date', 'no-asset', 'unknown']),
    currentVersion: text,
    latestVersion: text.optional(),
    releaseUrl: z.url().max(2048).optional(),
    /** 当前平台安装包；仅在 `update-available` 时存在。 */
    installer: z
      .object({ name: text, url: z.url().max(2048), size: z.number().nonnegative() })
      .strict()
      .optional(),
    /** 同一平台的 SHA256 清单；下载与打开前必须校验。 */
    checksum: z
      .object({ name: text, url: z.url().max(2048) })
      .strict()
      .optional(),
    reason: text.optional(),
  })
  .strict();

/**
 * 下载结果：下载完成只代表文件已通过 SHA256 校验，`opened` 表示系统是否成功
 * 唤起安装包；失败只返回稳定原因码与可选细节，页面负责转成中文提示。
 */
export const updateDownloadResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('downloaded'), filePath: text, opened: z.boolean() }).strict(),
  z.object({ status: z.literal('cancelled') }).strict(),
  z.object({ status: z.literal('failed'), reason: text, detail: text.optional() }).strict(),
]);
