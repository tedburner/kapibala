/**
 * @fileoverview 外部代理会话运维辅助：重命名、空闲槽位让路回收、跨项目引用装配与受限审查能力描述。
 *
 * 设计约束：
 * - 从 `ExternalSessionService` 独立拆出以严守单文件行数上限（≤600 行）；
 * - 引用装配在 Host 锁内调用 `formatReferencesForExternalPrompt`，分离气泡展示投影与外部 CLI `wirePromptText`；
 * - 严禁在日志或错误消息中暴露明文密钥或裸绝对路径。
 */

import fs from 'node:fs';
import { type EventLogger, SessionReferenceReader } from '@kiturone/kapibala';
import type {
  ViewCheckpointItem,
  ViewExternalHarnessProbe,
  ViewExternalSnapshot,
  ViewFileDiff,
} from '../../view-model/index.js';
import type { CheckpointService } from '../checkpoint/index.js';
import { redactText, sanitizeDisplayText } from '../redaction.js';
import {
  type ExternalReferenceDisplayItem,
  type FileReferenceSelection,
  type ReferenceSelection,
  formatReferencesForExternalPrompt,
} from '../reference-blocks.js';
import type { ExternalSessionRecord, ExternalSessionRegistry } from './registry.js';
import { type ExternalHarnessDefinition, ExternalHarnessError } from './types.js';

/** 外部会话正在执行轮次的预捕获基线快照，供运行中途绑定协作审查使用。 */
export interface ExternalActiveTurnBaseline {
  readonly turnId: string;
  readonly ordinal: number;
  readonly startTree: string;
  readonly skippedUntrackedFiles: readonly string[];
}

/** 外部代理提示词可选附带的结构化引用选择（兼容会话引用与跨项目文件/行段引用）。 */
export type ExternalPromptReferenceInput =
  | {
      readonly kind?: 'session';
      readonly sessionId: string;
      readonly recordId?: string;
      readonly recordIds?: readonly string[];
      readonly branchId?: string;
      readonly limit?: number;
      readonly sourceProjectKey?: string;
      readonly untilRecordId?: string;
    }
  | {
      readonly kind: 'file';
      readonly sourceProjectKey?: string;
      readonly relativePath: string;
      readonly startLine?: number;
      readonly endLine?: number;
    };

/** 外部会话轮次结算回调载荷，供宿主原子串联在途多 Agent 审查使用。 */
export interface ExternalTurnSettledOutcome {
  readonly status: 'completed' | 'aborted' | 'failed';
  readonly turnId: string;
  readonly baselineTree?: string;
  readonly snapshotTree?: string;
  readonly skippedUntrackedFiles?: readonly string[];
  readonly assistantReply?: string;
}

/** 外部代理发送轮次输入（支持可选结构化引用、接力上下文与结算回调）。 */
export interface ExternalPromptInput {
  readonly sessionId: string;
  readonly text: string;
  readonly expectedWorkspaceRoot?: string;
  readonly configOverrides?: {
    readonly modelId?: string;
    readonly modeId?: string;
    readonly thoughtLevel?: string;
  };
  readonly handoff?: { readonly fromTitle: string; readonly context: string };
  readonly references?: readonly ExternalPromptReferenceInput[];
  readonly onTurnSettled?: (outcome: ExternalTurnSettledOutcome) => void | Promise<void>;
}

/** 外部会话槽位最小运维视图接口（避免与 `service.ts` 循环依赖）。 */
export interface ExternalLiveSlotView {
  record: ExternalSessionRecord;
  launching?: boolean;
  configuring?: boolean;
  closing?: Promise<void>;
  readonly secrets: readonly string[];
  activeTurnBaseline?: ExternalActiveTurnBaseline;
}

/** `session-ops.ts` 执行上下文，由 `ExternalSessionService` 构造传入。 */
export interface ExternalSessionOpsContext {
  readonly homeDir: string;
  readonly registry: ExternalSessionRegistry;
  readonly liveSlots: ReadonlyMap<string, ExternalLiveSlotView>;
  readonly openingSessions: ReadonlyMap<string, unknown>;
  readonly maxActiveProcesses: number;
  readonly logger?: EventLogger;
  readonly resolveSessionId: (sessionId: string, expectedWorkspaceRoot?: string) => string;
  readonly verifyWorkspace: (record: ExternalSessionRecord, expectedWorkspaceRoot?: string) => void;
  readonly checkpoints?: CheckpointService;
  readonly requireTrustedRecord: (
    record: ExternalSessionRecord,
    opts?: { readonly allowRemovedWorktreeForReadOnly?: boolean },
  ) => {
    readonly projectRoot: string;
    readonly executionRoot: string;
  };
  readonly collectSecrets: (projectRoot: string, harnessId?: string) => readonly string[];
  readonly updateSlotRecord: (
    slot: ExternalLiveSlotView,
    patch: Partial<ExternalSessionRecord>,
  ) => void;
  readonly flushSlotImmediate: (slot: ExternalLiveSlotView) => void;
  readonly closeSession: (sessionId: string, expectedWorkspaceRoot?: string) => Promise<void>;
  readonly notifyListChanged: (record?: ExternalSessionRecord) => void;
  readonly getSnapshot?: (sessionId: string) => ViewExternalSnapshot;
}

/**
 * 评估外部代理是否具备已通过 M0 无工具隔离门禁的 `restrictedReview` 能力。
 *
 * 未通过同等级无工具隔离验真的驱动一律固化 `restrictedReview: false`。
 */
export function describeHarnessRestrictedReview(
  definition: ExternalHarnessDefinition,
  probe?: ViewExternalHarnessProbe,
): { readonly restrictedReview: boolean; readonly restrictedReviewReason?: string } {
  if (definition.transport !== 'claude-cli') {
    return {
      restrictedReview: false,
      restrictedReviewReason: '该外部代理尚未通过无工具受限隔离审查门禁',
    };
  }
  if (!definition.enabled) {
    return {
      restrictedReview: false,
      restrictedReviewReason: '该外部代理未启用',
    };
  }
  if (
    probe &&
    (!probe.available || probe.status === 'not_installed' || probe.status === 'needs_login')
  ) {
    return {
      restrictedReview: false,
      restrictedReviewReason: probe.reason ?? '该外部代理未安装或未完成登录',
    };
  }
  return { restrictedReview: true };
}

/**
 * 为活跃或已回收/归档的外部代理会话持久化自定义展示标题（`customTitle: true`）。
 *
 * 前置约束：标题先经 trim、脱敏与控制字符清洗；允许对空闲、运行中及归档会话执行。
 */
export async function executeExternalSessionRename(
  ctx: ExternalSessionOpsContext,
  input: {
    readonly sessionId: string;
    readonly title: string;
    readonly expectedWorkspaceRoot?: string;
  },
): Promise<{ readonly sessionId: string; readonly title: string; readonly customTitle: true }> {
  const rawTitle = input.title.trim();
  if (!rawTitle) {
    throw new ExternalHarnessError('EXTERNAL_CONFIG_INVALID', '会话标题不能为空');
  }
  const resolvedId = ctx.resolveSessionId(input.sessionId, input.expectedWorkspaceRoot);
  const liveSlot = ctx.liveSlots.get(resolvedId);
  const existingRecord = liveSlot?.record ?? ctx.registry.getRecord(resolvedId);
  if (!existingRecord) {
    throw new ExternalHarnessError(
      'EXTERNAL_CONFIG_INVALID',
      `未找到外部会话 '${input.sessionId}'`,
    );
  }
  ctx.verifyWorkspace(existingRecord, input.expectedWorkspaceRoot);
  const { projectRoot } = ctx.requireTrustedRecord(existingRecord, {
    allowRemovedWorktreeForReadOnly: true,
  });
  const secrets = liveSlot?.secrets ?? ctx.collectSecrets(projectRoot, existingRecord.harnessId);
  const cleanTitle = sanitizeDisplayText(redactText(rawTitle, secrets), 200);
  if (!cleanTitle) {
    throw new ExternalHarnessError('EXTERNAL_CONFIG_INVALID', '会话标题包含非法控制字符或为空');
  }
  const now = Date.now();
  if (liveSlot) {
    ctx.updateSlotRecord(liveSlot, {
      title: cleanTitle,
      customTitle: true,
      updatedAt: now,
    });
    ctx.flushSlotImmediate(liveSlot);
  } else {
    const updated = ctx.registry.renameRecord(resolvedId, cleanTitle);
    ctx.notifyListChanged(updated ?? existingRecord);
  }
  if (ctx.logger) {
    try {
      await ctx.logger.recordAudit({
        level: 'info',
        domain: 'host.external',
        event: 'external.session_renamed',
        sessionId: resolvedId,
        fields: {
          harnessId: existingRecord.harnessId,
          driverKind: existingRecord.transport,
          customTitle: true,
        },
      });
    } catch {
      /* 审计写盘异常不阻断重命名成功返回 */
    }
  }
  return { sessionId: resolvedId, title: cleanTitle, customTitle: true };
}

/**
 * 当并发外部子进程达到 `maxActiveProcesses`（默认 4）上限时，按最久未活跃顺序回收一个 `idle` 槽位。
 *
 * 供启动受限审查进程让路使用；审查进程本身结束后即刻销毁，不驻留空闲池。
 */
export async function reclaimIdleExternalSlot(
  ctx: ExternalSessionOpsContext,
  excludeSessionId?: string,
): Promise<{ readonly reclaimed: boolean; readonly reclaimedSessionId?: string }> {
  const activeCount = ctx.liveSlots.size + ctx.openingSessions.size;
  if (activeCount < ctx.maxActiveProcesses) {
    return { reclaimed: false };
  }
  let candidate: ExternalLiveSlotView | undefined;
  for (const slot of ctx.liveSlots.values()) {
    if (excludeSessionId && slot.record.id === excludeSessionId) continue;
    if (slot.closing || slot.configuring || slot.launching) continue;
    if (slot.record.status !== 'idle') continue;
    if (!candidate || slot.record.updatedAt < candidate.record.updatedAt) {
      candidate = slot;
    }
  }
  if (!candidate) {
    return { reclaimed: false };
  }
  const targetId = candidate.record.id;
  await ctx.closeSession(targetId);
  if (ctx.logger) {
    try {
      await ctx.logger.record({
        level: 'info',
        domain: 'host.external',
        event: 'external.idle_slot_reclaimed',
        sessionId: targetId,
        fields: {
          harnessId: candidate.record.harnessId,
          driverKind: candidate.record.transport,
          reclaimedSessionId: targetId,
        },
      });
    } catch {
      /* 运行日志异常不中断让路回收 */
    }
  }
  return { reclaimed: true, reclaimedSessionId: targetId };
}

/**
 * 在 Host 锁内统一装配外部代理提示词的结构化引用（跨项目会话 + 文件/行段），
 * 分离 UI 气泡展示文本与实际发往外部 CLI 的脱敏 `wirePromptText`。
 */
export async function resolveExternalPromptReferences(
  ctx: ExternalSessionOpsContext,
  input: {
    readonly sessionId: string;
    readonly currentProjectRoot: string;
    readonly userPrompt: string;
    readonly handoffContext?: string;
    readonly references?: readonly ExternalPromptReferenceInput[];
    readonly secrets: readonly string[];
  },
): Promise<{
  readonly displayPrompt: string;
  readonly displayReferences: readonly ExternalReferenceDisplayItem[];
  readonly wirePromptText: string;
}> {
  const rawRefs = input.references ?? [];
  if (rawRefs.length === 0) {
    const wire = input.handoffContext
      ? `${input.handoffContext}\n\n${input.userPrompt}`
      : input.userPrompt;
    return {
      displayPrompt: input.userPrompt,
      displayReferences: [],
      wirePromptText: wire,
    };
  }
  const sessionRefs: ReferenceSelection[] = [];
  const fileRefs: FileReferenceSelection[] = [];
  for (const ref of rawRefs) {
    if (ref.kind === 'file') {
      fileRefs.push({
        ...(ref.sourceProjectKey ? { sourceProjectKey: ref.sourceProjectKey } : {}),
        relativePath: ref.relativePath,
        ...(ref.startLine !== undefined ? { startLine: ref.startLine } : {}),
        ...(ref.endLine !== undefined ? { endLine: ref.endLine } : {}),
      });
    } else {
      const recordIds =
        ref.recordIds && ref.recordIds.length > 0
          ? ref.recordIds
          : ref.recordId
            ? [ref.recordId]
            : undefined;
      sessionRefs.push({
        sessionId: ref.sessionId,
        ...(recordIds ? { recordIds } : {}),
        ...(ref.branchId ? { branchId: ref.branchId } : {}),
        ...(ref.limit !== undefined ? { limit: ref.limit } : {}),
        ...(ref.sourceProjectKey ? { sourceProjectKey: ref.sourceProjectKey } : {}),
        ...(ref.untilRecordId ? { untilRecordId: ref.untilRecordId } : {}),
      });
    }
  }
  const reader = new SessionReferenceReader({ homeDirectory: ctx.homeDir });
  const formatted = await formatReferencesForExternalPrompt({
    reader,
    currentProjectRoot: input.currentProjectRoot,
    userPrompt: input.userPrompt,
    sessionReferences: sessionRefs,
    fileReferences: fileRefs,
    options: {
      homeDir: ctx.homeDir,
      extraSecrets: input.secrets,
      redact: (value) => redactText(value, input.secrets),
    },
  });
  if (formatted.crossProjectSources.length > 0 && ctx.logger) {
    for (const src of formatted.crossProjectSources) {
      try {
        await ctx.logger.recordAudit({
          level: 'info',
          domain: 'host.external',
          event: 'reference.cross_project_read',
          sessionId: input.sessionId,
          fields: {
            sourceProjectKey: src.projectKey,
            count: formatted.displayReferences.filter((r) => r.sourceProjectKey === src.projectKey)
              .length,
          },
        });
      } catch {
        /* 审计写盘异常不阻断主路径 */
      }
    }
  }
  const wirePromptText = input.handoffContext
    ? `${input.handoffContext}\n\n${formatted.wirePromptText}`
    : formatted.wirePromptText;
  return {
    displayPrompt: formatted.displayPrompt,
    displayReferences: formatted.displayReferences,
    wirePromptText,
  };
}

/**
 * 列出指定外部会话已捕获的轮次级 Shadow Git 检查点摘要。
 */
export async function listExternalSessionCheckpoints(
  ctx: ExternalSessionOpsContext,
  sessionId: string,
  expectedWorkspaceRoot?: string,
): Promise<ViewCheckpointItem[]> {
  const resolvedId = ctx.resolveSessionId(sessionId, expectedWorkspaceRoot);
  const record = ctx.liveSlots.get(resolvedId)?.record ?? ctx.registry.getRecord(resolvedId);
  if (!record) {
    throw new ExternalHarnessError('EXTERNAL_CONFIG_INVALID', `未找到外部会话 '${sessionId}'`);
  }
  const { projectRoot, executionRoot } = ctx.requireTrustedRecord(record, {
    allowRemovedWorktreeForReadOnly: true,
  });
  ctx.verifyWorkspace(record, expectedWorkspaceRoot);
  if (!ctx.checkpoints || !fs.existsSync(executionRoot)) return [];
  const secrets = ctx.collectSecrets(projectRoot);
  const items = await ctx.checkpoints.listCheckpoints({
    projectRoot,
    executionRoot,
    sessionId: record.id,
  });
  return items.map((item) => ({
    ordinal: item.ordinal,
    createdAt: item.createdAt,
    startTree: item.startTree,
    endTree: item.endTree,
    additions: item.additions,
    deletions: item.deletions,
    changedFilesCount: item.changedFiles.length,
    ...(item.label ? { label: sanitizeDisplayText(redactText(item.label, secrets), 120) } : {}),
  }));
}

/**
 * 读取指定外部会话单轮或跨轮聚合的真实文件 Diff 明细。
 */
export async function diffExternalSessionCheckpoints(
  ctx: ExternalSessionOpsContext,
  input: {
    readonly sessionId: string;
    readonly expectedWorkspaceRoot?: string;
    readonly ordinal?: number;
    readonly fromOrdinal?: number;
    readonly toOrdinal?: number;
    readonly includeLiveWorktree?: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<{
  readonly available: boolean;
  readonly files: ViewFileDiff[];
  readonly additions: number;
  readonly deletions: number;
  readonly truncated: boolean;
}> {
  const resolvedId = ctx.resolveSessionId(input.sessionId, input.expectedWorkspaceRoot);
  const record = ctx.liveSlots.get(resolvedId)?.record ?? ctx.registry.getRecord(resolvedId);
  if (!record) {
    throw new ExternalHarnessError(
      'EXTERNAL_CONFIG_INVALID',
      `未找到外部会话 '${input.sessionId}'`,
    );
  }
  const { projectRoot, executionRoot } = ctx.requireTrustedRecord(record, {
    allowRemovedWorktreeForReadOnly: true,
  });
  ctx.verifyWorkspace(record, input.expectedWorkspaceRoot);
  if (!ctx.checkpoints || !fs.existsSync(executionRoot)) {
    return { available: false, files: [], additions: 0, deletions: 0, truncated: false };
  }
  const secrets = ctx.collectSecrets(projectRoot);
  const result = await ctx.checkpoints.diff({
    projectRoot,
    executionRoot,
    sessionId: record.id,
    ...(input.ordinal !== undefined ? { ordinal: input.ordinal } : {}),
    ...(input.fromOrdinal !== undefined ? { fromOrdinal: input.fromOrdinal } : {}),
    ...(input.toOrdinal !== undefined ? { toOrdinal: input.toOrdinal } : {}),
    ...(input.includeLiveWorktree !== undefined
      ? { includeLiveWorktree: input.includeLiveWorktree }
      : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  return {
    available: result.available,
    additions: result.additions,
    deletions: result.deletions,
    truncated: result.truncated,
    files: result.files.map((f) => ({
      path: redactText(f.path, secrets),
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      binary: f.binary,
      patch: redactText(f.patch, secrets),
      truncated: f.truncated,
    })),
  };
}
