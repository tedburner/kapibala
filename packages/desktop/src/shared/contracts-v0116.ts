/**
 * @fileoverview v0.1.16 跨项目引用、外部会话重命名与多 Agent 协作审查桌面端契约。
 *
 * 设计约束：
 * - 独立拆出以维持 `contracts.ts` 存量行数防线，协作审查 DTO 位于 `contracts-v0116-collab.ts`；
 * - 所有跨项目引用与协作审查 DTO 严禁承载宿主机裸绝对路径或明文凭据；
 * - 兼容既有 `reference.*` 同项目调用，新增跨项目与文件引用字段一律向后兼容。
 */

import { z } from 'zod';
import {
  collaborationAgentRefSchema,
  collaborationFindingDispositionUpdateSchema,
  collaborationReviewReportSchema,
  collaborationRunSchema,
  collaborationTargetInputSchema,
} from './contracts-v0116-collab.js';

export {
  type DesktopCollaborationAgentRef,
  type DesktopCollaborationFinding,
  type DesktopCollaborationReviewReport,
  type DesktopCollaborationRun,
  type DesktopCollaborationTarget,
  type DesktopCollaborationUpdateEvent,
  type DesktopInlineCollaborationIntent,
  collaborationAgentRefSchema,
  collaborationCheckResultSchema,
  collaborationCoverageGapSchema,
  collaborationFindingDispositionUpdateSchema,
  collaborationFindingSchema,
  collaborationLineRangeSchema,
  collaborationMultiReviewSummarySchema,
  collaborationReviewReportSchema,
  collaborationRoundRecordSchema,
  collaborationRunSchema,
  collaborationTargetInputSchema,
  collaborationUpdateEventSchema,
  collaborationUpdatedNotificationSchema,
  inlineCollaborationIntentSchema,
} from './contracts-v0116-collab.js';

const id = z.string().min(1).max(256);
const text = z.string().max(100_000);
const session = z.object({ workspaceId: id, sessionId: id }).strict();

/** 引用消息角色枚举（与 Core `SessionReferenceReader` 一致）。 */
export const v0116ReferenceRoleSchema = z.enum(['user', 'assistant', 'branch_summary']);

/** 会话引用身份选择（支持同项目与跨可信项目，以及 `untilRecordId` 冻结截止锚点）。 */
export const v0116SessionReferenceSelectionSchema = z
  .object({
    kind: z.literal('session').optional(),
    sessionId: id,
    recordId: id.optional(),
    recordIds: z.array(id).max(8).optional(),
    branchId: id.optional(),
    limit: z.number().int().min(1).max(12).optional(),
    sourceProjectKey: id.optional(),
    untilRecordId: id.optional(),
  })
  .strict();

/** 文件/代码行段引用身份选择（客户端只传不透明 `sourceProjectKey` 与相对路径，严禁裸绝对路径）。 */
export const v0116FileReferenceSelectionSchema = z
  .object({
    kind: z.literal('file'),
    sourceProjectKey: id.optional(),
    relativePath: z.string().min(1).max(1024),
    startLine: z.number().int().positive().max(1_000_000).optional(),
    endLine: z.number().int().positive().max(1_000_000).optional(),
  })
  .strict();

/** 统一引用身份选择：兼容旧版会话引用并增量支持跨项目会话与文件/行段引用。 */
export const v0116ReferenceSelectionSchema = z.union([
  v0116SessionReferenceSelectionSchema,
  v0116FileReferenceSelectionSchema,
]);

/** 统一引用身份选择类型。 */
export type DesktopReferenceSelection = z.infer<typeof v0116ReferenceSelectionSchema>;

/** 跨项目会话候选条目（不暴露物理绝对路径）。 */
export const v0116ReferenceCandidateItemSchema = z
  .object({
    sessionId: id,
    title: text,
    lastActivityAt: z.number().int().nonnegative(),
    messageCount: z.number().int().nonnegative(),
    isDelegation: z.boolean().optional(),
    sourceProjectKey: id.optional(),
    projectDisplayName: z.string().max(200).optional(),
    isCurrentProject: z.boolean().optional(),
    branchId: id.optional(),
    latestRecordId: id.optional(),
  })
  .strict();

/** 跨项目两阶段会话检索命中项（跨项目条目不预渲染正文 snippet）。 */
export const v0116ReferenceSearchHitSchema = z
  .object({
    sessionId: id,
    title: text,
    recordId: id.optional(),
    branchId: id,
    role: v0116ReferenceRoleSchema.optional(),
    snippet: text.optional(),
    timestamp: z.number().int().nonnegative().optional(),
    sourceProjectKey: id.optional(),
    projectDisplayName: z.string().max(200).optional(),
    isCurrentProject: z.boolean().optional(),
    isSubdirectoryOfCurrent: z.boolean().optional(),
    lastActivityAt: z.number().int().nonnegative().optional(),
    messageCount: z.number().int().nonnegative().optional(),
    latestRecordId: id.optional(),
    matchSource: z.enum(['recent', 'title', 'body']).optional(),
  })
  .strict();

/** 引用消息记录只读快照。 */
export const v0116ReferenceRecordSnapshotSchema = z
  .object({
    recordId: id,
    role: v0116ReferenceRoleSchema,
    branchId: id,
    timestamp: z.number().int().nonnegative(),
    text,
    truncated: z.boolean(),
  })
  .strict();

/** 跨项目文件/行段只读片段响应 Schema。 */
export const v0116FileReferenceSnippetSchema = z
  .object({
    sourceProjectKey: id,
    projectDisplayName: z.string().max(200),
    isCrossProject: z.boolean(),
    relativePath: z.string().min(1).max(1024),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    totalLines: z.number().int().nonnegative(),
    text,
    truncated: z.boolean(),
    contentDigest: z.string().min(1).max(128),
  })
  .strict();

/** 拖拽/解析后的安全文件引用条目（仅返回不透明 `sourceProjectKey` 与相对路径）。 */
export const v0116ResolvedFileReferenceSchema = z
  .object({
    sourceProjectKey: id,
    projectDisplayName: z.string().max(200),
    isCrossProject: z.boolean(),
    relativePath: z.string().min(1).max(1024),
    fileName: z.string().min(1).max(256),
    byteLength: z.number().int().nonnegative().optional(),
  })
  .strict();

/** v0.1.16 新增与扩展 RPC 参数 Schema。 */
export const V0116_PARAMS = {
  'reference.candidates': z
    .object({
      workspaceId: id,
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().nonnegative().optional(),
      scope: z.enum(['current', 'trusted']).optional(),
      excludeSessionId: id.optional(),
    })
    .strict(),
  'reference.search': z
    .object({
      workspaceId: id,
      query: z.string().max(4096),
      limit: z.number().int().min(1).max(200).optional(),
      offset: z.number().int().nonnegative().optional(),
      scope: z.enum(['current', 'trusted']).optional(),
      excludeSessionId: id.optional(),
    })
    .strict(),
  'reference.read': z
    .object({
      workspaceId: id,
      sessionId: id,
      recordIds: z.array(id).max(8).optional(),
      branchId: id.optional(),
      limit: z.number().int().min(1).max(12).optional(),
      sourceProjectKey: id.optional(),
      untilRecordId: id.optional(),
    })
    .strict(),
  'reference.readFile': z
    .object({
      workspaceId: id,
      sourceProjectKey: id.optional(),
      relativePath: z.string().min(1).max(1024),
      startLine: z.number().int().positive().max(1_000_000).optional(),
      endLine: z.number().int().positive().max(1_000_000).optional(),
    })
    .strict(),
  'reference.resolveFiles': z
    .object({
      workspaceId: id,
      hostPaths: z.array(z.string().min(1).max(4096)).max(16).optional(),
      relativePaths: z.array(z.string().min(1).max(1024)).max(16).optional(),
    })
    .strict(),
  'external.rename': session.extend({ title: z.string().trim().min(1).max(200) }),
  'collaboration.start': z
    .object({
      workspaceId: id,
      sessionId: id,
      isExternal: z.boolean().optional(),
      anchorTurnId: id.optional(),
      requestId: id.optional(),
      reviewer: collaborationAgentRefSchema,
      target: collaborationTargetInputSchema,
      taskSummary: z.string().max(8_192).optional(),
      mode: z.enum(['iterative_review', 'fixed_snapshot_multi_review']).optional(),
      maxRounds: z.number().int().min(1).max(3).optional(),
      multiReviewCount: z.number().int().min(1).max(5).optional(),
      autoFix: z.boolean().optional(),
      requireChecksPassed: z.boolean().optional(),
    })
    .strict(),
  'collaboration.get': z
    .object({
      workspaceId: id,
      runId: id.optional(),
      sessionId: id.optional(),
      afterSeq: z.number().int().nonnegative().optional(),
    })
    .strict(),
  'collaboration.report': z
    .object({
      workspaceId: id,
      runId: id,
      round: z.number().int().positive(),
      cursor: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    })
    .strict(),
  'collaboration.resume': z
    .object({
      workspaceId: id,
      runId: id,
      expectedVersion: z.number().int().positive(),
      action: z.enum([
        'send_fix',
        'send_fix_on_latest_tree',
        're_review_latest_tree',
        'retry_invalid_round',
        'accept_and_finish',
        'update_finding_dispositions',
      ]),
      findingDispositions: z.array(collaborationFindingDispositionUpdateSchema).max(200).optional(),
      selectedFindingIds: z.array(id).max(200).optional(),
    })
    .strict(),
  'collaboration.cancel': z
    .object({ workspaceId: id, runId: id, reason: z.string().max(512).optional() })
    .strict(),
} as const;

/** v0.1.16 新增与扩展 RPC 响应 Schema。 */
export const V0116_RESULTS = {
  'reference.candidates': z
    .object({
      items: z.array(v0116ReferenceCandidateItemSchema).max(100),
      total: z.number().int().nonnegative().optional(),
      nextOffset: z.number().int().positive().optional(),
      hasOtherTrustedHits: z.boolean().optional(),
    })
    .strict(),
  'reference.search': z
    .object({
      hits: z.array(v0116ReferenceSearchHitSchema).max(200),
      total: z.number().int().nonnegative().optional(),
      nextOffset: z.number().int().positive().optional(),
      hasOtherTrustedHits: z.boolean().optional(),
      partial: z.boolean().optional(),
      partialReasons: z.array(z.string().max(256)).max(32).optional(),
    })
    .strict(),
  'reference.read': z
    .object({
      sessionId: id,
      title: text.optional(),
      branchId: id,
      records: z.array(v0116ReferenceRecordSnapshotSchema).max(12),
      partial: text.optional(),
      sourceProjectKey: id.optional(),
      projectDisplayName: z.string().max(200).optional(),
      isCrossProject: z.boolean().optional(),
    })
    .strict(),
  'reference.readFile': v0116FileReferenceSnippetSchema,
  'reference.resolveFiles': z
    .object({
      items: z.array(v0116ResolvedFileReferenceSchema).max(16),
      rejected: z
        .array(
          z
            .object({
              name: z.string().max(256),
              code: z.string().max(100),
              message: z.string().max(512),
            })
            .strict(),
        )
        .max(16),
    })
    .strict(),
  'external.rename': z
    .object({ sessionId: id, title: z.string().min(1).max(200), customTitle: z.literal(true) })
    .strict(),
  'collaboration.start': z.object({ run: collaborationRunSchema }).strict(),
  'collaboration.get': z
    .object({
      run: collaborationRunSchema.nullable(),
      runs: z.array(collaborationRunSchema).max(64).optional(),
    })
    .strict(),
  'collaboration.report': z
    .object({
      runId: id,
      round: z.number().int().positive(),
      report: collaborationReviewReportSchema,
      nextCursor: z.number().int().positive().optional(),
      totalFindings: z.number().int().nonnegative(),
    })
    .strict(),
  'collaboration.resume': z.object({ run: collaborationRunSchema }).strict(),
  'collaboration.cancel': z.object({ run: collaborationRunSchema }).strict(),
} as const;

/** v0.1.16 新增 `DesktopAPI.collaboration` 命名空间契约。 */
export interface V0116DesktopApiExtension {
  collaboration: {
    start(
      params: z.infer<(typeof V0116_PARAMS)['collaboration.start']>,
    ): Promise<z.infer<(typeof V0116_RESULTS)['collaboration.start']>>;
    get(
      params: z.infer<(typeof V0116_PARAMS)['collaboration.get']>,
    ): Promise<z.infer<(typeof V0116_RESULTS)['collaboration.get']>>;
    report(
      params: z.infer<(typeof V0116_PARAMS)['collaboration.report']>,
    ): Promise<z.infer<(typeof V0116_RESULTS)['collaboration.report']>>;
    resume(
      params: z.infer<(typeof V0116_PARAMS)['collaboration.resume']>,
    ): Promise<z.infer<(typeof V0116_RESULTS)['collaboration.resume']>>;
    cancel(
      params: z.infer<(typeof V0116_PARAMS)['collaboration.cancel']>,
    ): Promise<z.infer<(typeof V0116_RESULTS)['collaboration.cancel']>>;
  };
}
