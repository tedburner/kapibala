import { z } from 'zod';
import { id, imageAttachmentSchema, text } from './primitives.js';

export const logScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const logProcessSchema = z.enum(['cli', 'daemon', 'sdk', 'main', 'agent-host', 'renderer']);
/** 脱敏结构化日志事件只读载荷 Schema（严格限制标量字段，零凭证与多行原文）。 */
export const LogEventSchema = z
  .object({
    schemaVersion: z.literal(1),
    timestamp: text,
    level: z.enum(['trace', 'debug', 'info', 'warn', 'error']),
    channel: z.enum(['operation', 'audit']),
    domain: z.string().max(64).optional(),
    process: logProcessSchema.optional(),
    event: z.string().min(1).max(200),
    sessionId: z.string().max(256),
    conversationId: z.string().max(256).optional(),
    runId: z.string().max(256).optional(),
    operationId: z.string().max(256).optional(),
    toolUseId: z.string().max(256).optional(),
    fields: z.record(z.string(), logScalarSchema),
  })
  .strict();
/** 双通道日志磁盘占用与今日告警计数 Schema。 */
export const LogStatsSchema = z
  .object({
    logsBytes: z.number().int().nonnegative(),
    auditBytes: z.number().int().nonnegative(),
    logsFileCount: z.number().int().nonnegative(),
    auditFileCount: z.number().int().nonnegative(),
    todayWarnCount: z.number().int().nonnegative(),
    todayErrorCount: z.number().int().nonnegative(),
    auditEventCount: z.number().int().nonnegative(),
  })
  .strict();
/** 脱敏诊断导出包 Schema（与 `ViewDiagnosticBundle` 严格同构，不含任何密钥、裸路径或对话正文）。 */
export const DiagnosticBundleSchema = z
  .object({
    schemaVersion: z.literal(1),
    generatedAt: text,
    appVersion: text,
    platform: text,
    arch: text,
    nodeVersion: text,
    stats: LogStatsSchema,
    recentIssues: z.array(LogEventSchema).max(200),
    recentAudit: z.array(LogEventSchema).max(200),
  })
  .strict();

export const contextCategoryKeySchema = z.enum([
  'system',
  'tools',
  'injections',
  'skills',
  'user',
  'thinking',
  'assistant',
  'toolResults',
]);
export const currencyLedgerSchema = z
  .object({
    CNY: z.number().nonnegative().optional(),
    USD: z.number().nonnegative().optional(),
  })
  .strict();
export const contextTrendPointSchema = z
  .object({
    index: z.number().int().nonnegative(),
    kind: z.enum(['step', 'turn']),
    label: text,
    totalTokens: z.number().int().nonnegative(),
    deltaTokens: z.number().int(),
    promptTokens: z.number().int().nonnegative(),
    completionTokens: z.number().int().nonnegative(),
    cachedTokens: z.number().int().nonnegative(),
    flags: z.array(z.enum(['injection', 'compaction', 'prune', 'modelSwitch'])).max(16),
  })
  .strict();
/** 工作台「上下文」Tab 的只读 8 维构成与编队账本 Schema（与 `ViewContextInspection` 同构）。 */
export const ContextInspectionSchema = z
  .object({
    sessionId: id,
    isExternal: z.boolean(),
    externalNote: text.optional(),
    modelId: text,
    modelLabel: text,
    providerFamily: text,
    supportsVision: z.boolean(),
    contextWindowTokens: z.number().int().nonnegative(),
    compactionThresholdTokens: z.number().int().nonnegative(),
    usedTokens: z.number().int().nonnegative(),
    usageRatio: z.number().nonnegative(),
    turnCount: z.number().int().nonnegative(),
    stepCount: z.number().int().nonnegative(),
    skillLoadCount: z.number().int().nonnegative(),
    modelReplyCount: z.number().int().nonnegative(),
    eventsSummary: z
      .object({
        injections: z.number().int().nonnegative(),
        compactions: z.number().int().nonnegative(),
        prunes: z.number().int().nonnegative(),
        modelSwitches: z.number().int().nonnegative(),
      })
      .strict(),
    ioSummary: z
      .object({
        userPrompts: z.number().int().nonnegative(),
        fileReads: z.number().int().nonnegative(),
        fileWrites: z.number().int().nonnegative(),
        shellCommands: z.number().int().nonnegative(),
        toolCalls: z.number().int().nonnegative(),
      })
      .strict(),
    fleet: z
      .object({
        currentAgent: z
          .object({
            tokens: z.number().int().nonnegative(),
            promptTokens: z.number().int().nonnegative(),
            completionTokens: z.number().int().nonnegative(),
            cachedTokens: z.number().int().nonnegative(),
            cacheCreationTokens: z.number().int().nonnegative(),
            cachedRatio: z.number().nonnegative(),
            costFormatted: text,
            costsByCurrency: currencyLedgerSchema.optional(),
            costAvailable: z.boolean(),
          })
          .strict(),
        subagents: z
          .array(
            z
              .object({
                agentId: text,
                sessionId: id.optional(),
                label: text,
                role: text,
                kind: z.enum(['ephemeral', 'detached']),
                status: text,
                tokens: z.number().int().nonnegative(),
                costFormatted: text,
                costsByCurrency: currencyLedgerSchema.optional(),
              })
              .strict(),
          )
          .max(200),
        totalTokens: z.number().int().nonnegative(),
        totalCostFormatted: text,
        totalCostsByCurrency: currencyLedgerSchema.optional(),
        costAvailable: z.boolean(),
      })
      .strict(),
    categories: z
      .array(
        z
          .object({
            key: contextCategoryKeySchema,
            tokens: z.number().int().nonnegative(),
            ratio: z.number().nonnegative(),
            itemCount: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(16),
    toolSchemas: z
      .array(
        z
          .object({
            name: text,
            source: text,
            tokens: z.number().int().nonnegative(),
            descriptionPreview: text,
          })
          .strict(),
      )
      .max(1000),
    timing: z
      .object({
        waitDurationMs: z.number().nonnegative(),
        thinkingDurationMs: z.number().nonnegative(),
        generationDurationMs: z.number().nonnegative(),
        toolDurationMs: z.number().nonnegative(),
        totalDurationMs: z.number().nonnegative(),
        throughputTokPerSec: z.number().nonnegative().nullable(),
      })
      .strict(),
    stepTrends: z.array(contextTrendPointSchema).max(2000),
    turnTrends: z.array(contextTrendPointSchema).max(2000),
    browserItems: z
      .array(
        z
          .object({
            id: text,
            sequence: z.number().int().nonnegative(),
            category: contextCategoryKeySchema,
            title: text,
            subtitle: text.optional(),
            sourceTag: text.optional(),
            tokens: z.number().int().nonnegative(),
            shareRatio: z.number().nonnegative(),
            pruned: z.boolean().optional(),
            isNewInLatestTurn: z.boolean().optional(),
            preview: text,
            attachment: imageAttachmentSchema.optional(),
          })
          .strict(),
      )
      .max(5000),
  })
  .strict();

/** 每个回复同样校验白名单；不把原始历史或设置对象反传给页面。 */
export const gitBranches = z
  .object({ currentBranch: id.optional(), branches: z.array(id).max(500) })
  .strict();
