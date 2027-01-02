import { AbortError, KapibalaError } from '../../errors/index.js';
import type { SimpleModelRouter } from '../../models/router.js';
import type { CanonicalMessage, Usage } from '../../types/index.js';
import type { TokenEstimator } from '../budget.js';
import { identifyHistory } from '../history.js';
import type { ContextManager } from '../manager.js';
import {
  type BranchSummaryPayload,
  type SessionRecord,
  type StatefulMessageStore,
  assertClosedToolTransaction,
  supportsSessionState,
} from '../session-store.js';
import type { MessageStore } from '../store/index.js';
import { SummaryService, formatContextSummaryAsText, truncateToolOutput } from '../summary.js';
import type { CreateBranchWithSummaryOptions } from './types.js';

/** 具备会话分支能力的 Store 子集；分支原语只存在于 v2 会话实现，旧 SDK Store 不满足。 */
export interface BranchingMessageStore extends StatefulMessageStore {
  createBranch(branchId: string, baseRecordId: string): Promise<SessionRecord>;
  selectBranch(branchId: string): Promise<SessionRecord>;
  appendBranchSummary?(payload: BranchSummaryPayload): Promise<SessionRecord>;
  buildProjection?(options?: {
    branchId?: string;
    leafRecordId?: string;
  }): Promise<CanonicalMessage[]>;
  readRecords?(): Promise<SessionRecord[]>;
  getActiveBranchId?(): string;
  isReadOnly?(): boolean;
}

/** 判断 Store 是否同时支持状态读取与分支切换；缺任一项时重试必须显式失败而不是降级。 */
export function hasBranchingStore(store: StatefulMessageStore): store is BranchingMessageStore {
  return (
    typeof (store as Partial<BranchingMessageStore>).createBranch === 'function' &&
    typeof (store as Partial<BranchingMessageStore>).selectBranch === 'function'
  );
}

/** `AgentSession` 暴露给分支与回退操作模块的最小内部协作者视图。 */
export interface SessionBranchOpsHost {
  readonly store?: MessageStore;
  readonly initialized: boolean;
  activeRun: boolean;
  readonly history: CanonicalMessage[];
  readonly context: ContextManager;
  readonly router: SimpleModelRouter;
  readonly projectRoot: string;
  readonly estimator?: TokenEstimator;
  init(): Promise<void>;
  assertIdle(operation: string): void;
  pullExternalAppends(): Promise<boolean>;
  reloadFromStore(store: StatefulMessageStore): Promise<void>;
  accountSummaryUsage(attemptId: string, usage?: Usage): void;
}

export async function rewindLastTurnOp(
  host: SessionBranchOpsHost,
  options?: { readonly targetMessageId?: string },
): Promise<{
  branchId: string;
  previousBranchId: string;
  rewoundUserMessage?: CanonicalMessage;
  rewoundAt?: number;
}> {
  host.assertIdle('rewind last turn');
  host.activeRun = true;
  try {
    if (!host.initialized) await host.init();
    const stateful = host.store && supportsSessionState(host.store) ? host.store : undefined;
    const branching = stateful && hasBranchingStore(stateful) ? stateful : undefined;
    if (!branching || branching.isReadOnly?.())
      throw new KapibalaError('Session store does not support rewinding the last turn', {
        code: 'REWIND_UNAVAILABLE',
        retryPolicy: 'after_user_action',
        safeMessage: '当前会话不支持重试上一轮',
      });
    await host.pullExternalAppends();
    const before = await branching.loadState();
    const previousBranchId = branching.getActiveBranchId?.() ?? before.activeBranchId;
    const runRecords = before.records.filter((record) => record.type === 'run_started');

    let targetRun = runRecords.at(-1);
    let matchedUser: CanonicalMessage | undefined;
    const targetMessageId = options?.targetMessageId?.trim();
    if (targetMessageId) {
      matchedUser = host.history.find((msg) => msg.role === 'user' && msg.id === targetMessageId);
      if (!matchedUser) {
        throw new KapibalaError(`Target user message not found for rewind: ${targetMessageId}`, {
          code: 'REWIND_UNAVAILABLE',
          retryPolicy: 'after_user_action',
          safeMessage: '未找到待重试的历史轮次消息',
        });
      }
      const targetInteractionId = matchedUser.interactionId;
      targetRun = targetInteractionId
        ? runRecords.find(
            (record) =>
              String(record.payload.runId ?? record.payload.interactionId ?? '') ===
              targetInteractionId,
          )
        : undefined;
      if (!targetRun) {
        const msgRecordIndex = before.records.findIndex(
          (record) =>
            record.type === 'message' &&
            (record.recordId === targetMessageId ||
              (record.payload as { id?: unknown }).id === targetMessageId),
        );
        if (msgRecordIndex >= 0) {
          for (let i = msgRecordIndex; i >= 0; i--) {
            if (before.records[i]?.type === 'run_started') {
              targetRun = before.records[i];
              break;
            }
          }
        }
      }
    } else {
      const lastRunId = String(targetRun?.payload.runId ?? targetRun?.payload.interactionId ?? '');
      matchedUser =
        (lastRunId
          ? host.history.find((msg) => msg.role === 'user' && msg.interactionId === lastRunId)
          : undefined) ??
        [...host.history]
          .reverse()
          .find((msg) => msg.role === 'user' && !msg.watchSource && !msg.subagentSource);
    }

    if (!targetRun?.parentId)
      throw new KapibalaError('No turn available to rewind', {
        code: 'REWIND_UNAVAILABLE',
        retryPolicy: 'after_user_action',
        safeMessage: '没有可重试的上一轮对话',
      });
    const rewoundUserMessage = matchedUser ? structuredClone(matchedUser) : undefined;
    const rewoundAt = rewoundUserMessage?.timestamp;

    const branchId = `retry-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    await branching.createBranch(branchId, targetRun.parentId);
    await branching.selectBranch(branchId);

    await host.reloadFromStore(branching);
    return {
      branchId,
      previousBranchId,
      ...(rewoundUserMessage ? { rewoundUserMessage } : {}),
      ...(rewoundAt !== undefined ? { rewoundAt } : {}),
    };
  } finally {
    host.activeRun = false;
  }
}

/**
 * 空闲时切回指定既有分支并完整重建内存历史、投影与 usage 统计（用于重试启动前失败时的无损回滚）。
 */
export async function restoreBranchOp(host: SessionBranchOpsHost, branchId: string): Promise<void> {
  host.assertIdle('restore session branch');
  host.activeRun = true;
  try {
    if (!host.initialized) await host.init();
    const stateful = host.store && supportsSessionState(host.store) ? host.store : undefined;
    const branching = stateful && hasBranchingStore(stateful) ? stateful : undefined;
    if (!branching || branching.isReadOnly?.()) return;
    await branching.selectBranch(branchId);
    await host.reloadFromStore(branching);
  } finally {
    host.activeRun = false;
  }
}

/** 从状态化存储重载当前活动分支的历史、轮次、用量统计与上下文投影。 */

export async function createBranchWithSummaryOp(
  host: SessionBranchOpsHost,
  branchId: string,
  options?: CreateBranchWithSummaryOptions,
): Promise<{ branchId: string; summary: string }> {
  host.assertIdle('create branch with summary');
  host.activeRun = true;
  try {
    if (!host.initialized) await host.init();
    const stateful = host.store && supportsSessionState(host.store) ? host.store : undefined;
    const branching = stateful && hasBranchingStore(stateful) ? stateful : undefined;
    if (!branching || branching.isReadOnly?.()) {
      throw new KapibalaError('Session store does not support branching with summary', {
        code: 'BRANCH_UNAVAILABLE',
        retryPolicy: 'after_user_action',
        safeMessage: '当前会话不支持创建附带摘要的分支',
      });
    }
    await host.pullExternalAppends();
    if (!branchId || typeof branchId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(branchId)) {
      throw new Error(
        'Branch ID must be a non-empty string containing only alphanumeric, hyphen or underscore characters',
      );
    }
    const before = await branching.loadState();
    if (before.branchLeaves.has(branchId)) {
      throw new Error(`Branch already exists: ${branchId}`);
    }
    const sourceBranchId = branching.getActiveBranchId?.() ?? before.activeBranchId;
    const allRecords = branching.readRecords ? await branching.readRecords() : undefined;
    const fallbackRootId = allRecords?.[0]?.recordId;
    const targetBaseRecordId = options?.baseRecordId ?? before.activeLeafId ?? fallbackRootId;
    if (!targetBaseRecordId) {
      throw new KapibalaError('No base record available for branching', {
        code: 'BRANCH_UNAVAILABLE',
        retryPolicy: 'after_user_action',
        safeMessage: '当前会话缺少可用的分支切点记录',
      });
    }
    if (allRecords) {
      assertClosedToolTransaction(allRecords, targetBaseRecordId);
    }

    let summary: string;
    let generatedBy: 'model' | 'host';
    let modelId: string | undefined;

    if (options?.customSummary !== undefined) {
      const trimmed = options.customSummary.trim();
      if (!trimmed) {
        throw new KapibalaError('Branch summary text must not be empty', {
          code: 'INVALID_BRANCH_SUMMARY',
          safeMessage: '分支摘要内容不能为空',
        });
      }
      summary = truncateToolOutput(trimmed, 4000);
      generatedBy = 'host';
    } else {
      const sourceHistory =
        options?.baseRecordId && branching.buildProjection
          ? identifyHistory(
              await branching.buildProjection({
                branchId: sourceBranchId,
                leafRecordId: targetBaseRecordId,
              }),
              'branch-summary',
            )
          : identifyHistory(host.context.project(host.history), 'branch-summary');
      const hasConversationMessages = sourceHistory.some(
        (msg) => msg.role === 'user' || msg.role === 'assistant',
      );
      if (!hasConversationMessages) {
        summary = `源于分支 ${sourceBranchId}（切点尚无历史对话正文）。`;
        generatedBy = 'host';
      } else {
        if (options?.signal?.aborted) throw new AbortError();
        const summaryService = new SummaryService({
          router: host.router,
          projectRoot: host.projectRoot,
          estimator: host.estimator,
          onUsage: async (attemptId, usage, usedModelId) => {
            if (host.store && supportsSessionState(host.store)) {
              await host.store.appendRecord('usage', {
                attemptId,
                role: 'summary',
                modelId: usedModelId,
                usage: usage ? { ...usage } : undefined,
                usageKnown: usage !== undefined,
              });
            }
            host.accountSummaryUsage(attemptId, usage);
          },
        });
        const candidate = await summaryService.generate(sourceHistory, undefined, options?.signal);
        summary = formatContextSummaryAsText(candidate.summary);
        generatedBy = 'model';
        modelId = candidate.modelId;
      }
    }

    await branching.createBranch(branchId, targetBaseRecordId);
    await branching.selectBranch(branchId);
    if (branching.appendBranchSummary) {
      await branching.appendBranchSummary({
        summary,
        sourceBranchId,
        generatedBy,
        ...(modelId ? { modelId } : {}),
      });
    } else {
      await branching.appendRecord(
        'branch_summary',
        {
          branchId,
          sourceBranchId,
          summary,
          generatedBy,
          ...(modelId ? { modelId } : {}),
        },
        { branchId },
      );
    }

    await host.reloadFromStore(branching);
    return { branchId, summary };
  } finally {
    host.activeRun = false;
  }
}
