import { randomUUID } from 'node:crypto';
import type { ApprovalChannel, ApprovalChoice, ApprovalRequest } from '@kiturone/kapibala';
import {
  APPROVAL_RESPONSE_SCHEMA,
  type ApprovalPrompt,
  DEFAULT_LIMITS,
  type PendingApproval,
  type SessionControl,
  isJsonData,
  matchesSchema,
} from '@kiturone/kapibala-host/protocol';
import {
  sanitizeApprovalBatchItems,
  sanitizeApprovalImpact,
  sanitizeSuggestedRule,
} from './approval-description.js';
import { sanitizeDisplayText } from './redaction.js';

/** 宿主提供实际控制归属与安全展示；无法描述完整目标时必须返回 undefined。 */
export interface RpcApprovalOptions {
  identity(request?: ApprovalRequest): (SessionControl & { runId: string }) | undefined;
  request(prompt: ApprovalPrompt, signal: AbortSignal): Promise<unknown>;
  describe(request: ApprovalRequest): string | undefined;
  /** 可选会话级凭据脱敏器；用于对 `suggestedRule`、`impact.writes` 与 `batchItems` 逐项脱敏校验。 */
  redact?(text: string): string;
  /** 控制连接是否支持接收 v0.1.6 `subagentOrigin` 字段；缺省为 true，向旧版客户端下发时置 false。 */
  includeSubagentOrigin?(request: ApprovalRequest): boolean;
  /** 控制连接是否协商了 `'permission-rules'` 能力（决定是否下发建议规则、风险等级与 `P2.1` 批次明细）。 */
  includePermissionRules?(request: ApprovalRequest): boolean;
  closed?(approvalId: string): void;
}

/**
 * 只把展示目标与五选一决策跨进程传递；原始参数、执行身份和会话缓存留在 Core。
 * 即使对端忽略取消信号，超时/断线也能确定性收敛，旧控制代际回复永不生效。
 */
export class RpcApprovalChannel implements ApprovalChannel {
  private readonly pending = new Map<string, { cancel(): void; summary: PendingApproval }>();
  private disposed = false;
  constructor(private readonly options: RpcApprovalOptions) {}

  /** 返回快照可展示的待审批摘要；控制权与回复资格仍由既有校验决定。 */
  pendingApprovals(): PendingApproval[] {
    return [...this.pending.values()].map(({ summary }) => ({ ...summary }));
  }

  /** 任何关联、展示或传输失败均拒绝，不把异常转换成隐式允许。 */
  requestApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalChoice> {
    if (this.disposed || signal?.aborted || this.pending.size >= DEFAULT_LIMITS.maxPendingApprovals)
      return Promise.resolve('cancel');
    let target: string | undefined;
    let identity: ReturnType<RpcApprovalOptions['identity']>;
    try {
      target = this.options.describe(request);
      const current = this.options.identity(request);
      identity = current ? { ...current } : undefined;
    } catch {
      return Promise.resolve('cancel');
    }
    if (!target || !identity) return Promise.resolve('cancel');
    const sanitizedBatchItems =
      request.batchItems && request.batchItems.length > 0
        ? sanitizeApprovalBatchItems(request.batchItems, this.options.redact)
        : undefined;
    if (request.batchItems && request.batchItems.length > 0 && !sanitizedBatchItems) {
      return Promise.resolve('cancel');
    }
    const sanitizedImpact = request.impact
      ? sanitizeApprovalImpact(request.impact, this.options.redact)
      : undefined;
    if (request.impact && !sanitizedImpact) {
      return Promise.resolve('cancel');
    }
    const sanitizedSuggestedRule = request.suggestedRule
      ? sanitizeSuggestedRule(request.suggestedRule, this.options.redact)
      : undefined;
    const snapshot = identity;
    const allowSubagentOrigin = this.options.includeSubagentOrigin?.(request) ?? true;
    const subagentOrigin =
      allowSubagentOrigin && request.subagentOrigin
        ? {
            agentId: request.subagentOrigin.agentId,
            role: request.subagentOrigin.role,
            description:
              sanitizeDisplayText(request.subagentOrigin.description, 400) ||
              request.subagentOrigin.role,
            ...(request.subagentOrigin.childSessionId
              ? { childSessionId: request.subagentOrigin.childSessionId }
              : {}),
            parentSessionId: request.subagentOrigin.parentSessionId,
          }
        : undefined;
    const approvalId = randomUUID();
    const controller = new AbortController();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (choice: ApprovalChoice) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        this.pending.delete(approvalId);
        controller.abort();
        try {
          this.options.closed?.(approvalId);
        } catch {
          /* 观察失败不能改变审批结果。 */
        }
        resolve(choice);
      };
      const cancel = () => finish('cancel');
      const timer = setTimeout(cancel, DEFAULT_LIMITS.approvalTimeoutMs);
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) {
        cancel();
        return;
      }
      const allowPermissionRules = this.options.includePermissionRules?.(request) ?? false;
      // 旧客户端不识别结构化 `batchItems` 时，把全部批次子项摘要并入 `target`，避免盲批隐藏子调用。
      const finalTarget =
        !allowPermissionRules && sanitizedBatchItems && sanitizedBatchItems.length > 1
          ? `${target}\n批次合并 (${sanitizedBatchItems.length} 项):\n${sanitizedBatchItems
              .map((item, idx) => `  ${idx + 1}. ${item.summary}`)
              .join('\n')}`
          : target;
      const prompt: ApprovalPrompt = {
        ...snapshot,
        approvalId,
        toolName: request.toolName,
        target: finalTarget,
        sessionAllowed: request.sessionAllowed,
        expiresAt: Date.now() + DEFAULT_LIMITS.approvalTimeoutMs,
        ...(subagentOrigin ? { subagentOrigin } : {}),
        ...(allowPermissionRules
          ? {
              ...(request.projectRuleAllowed !== undefined
                ? { projectRuleAllowed: request.projectRuleAllowed }
                : {}),
              ...(request.riskClass ? { riskClass: request.riskClass } : {}),
              ...(sanitizedSuggestedRule ? { suggestedRule: sanitizedSuggestedRule } : {}),
              ...(sanitizedImpact ? { impact: sanitizedImpact } : {}),
              ...(sanitizedBatchItems && sanitizedBatchItems.length > 0
                ? { batchItems: sanitizedBatchItems }
                : {}),
            }
          : {}),
      };
      this.pending.set(approvalId, {
        cancel,
        summary: {
          approvalId,
          toolName: prompt.toolName,
          target: prompt.target,
          expiresAt: prompt.expiresAt,
        },
      });
      Promise.resolve()
        .then(() => this.options.request(prompt, controller.signal))
        .then((reply) => {
          if (settled) return;
          const current = this.options.identity(request);
          const isBackgroundCapable = request.subagentOrigin !== undefined;
          if (
            !current ||
            current.sessionId !== snapshot.sessionId ||
            current.streamEpoch !== snapshot.streamEpoch ||
            current.controlEpoch !== snapshot.controlEpoch ||
            (!isBackgroundCapable && current.runId !== snapshot.runId) ||
            !isJsonData(reply) ||
            !matchesSchema(reply, APPROVAL_RESPONSE_SCHEMA)
          ) {
            cancel();
            return;
          }
          const choice = (reply as { choice: ApprovalChoice }).choice;
          if (choice === 'allow_session' && !request.sessionAllowed) {
            finish('cancel');
            return;
          }
          if (
            choice === 'allow_project' &&
            (!allowPermissionRules || !request.projectRuleAllowed || !sanitizedSuggestedRule)
          ) {
            finish('cancel');
            return;
          }
          if (choice === 'allow_global' && (!allowPermissionRules || !sanitizedSuggestedRule)) {
            finish('cancel');
            return;
          }
          finish(choice);
        })
        .catch(cancel);
    });
  }

  /** 撤销全部在途审批；重复调用幂等，关闭后不再创建新请求。 */
  dispose(): void {
    this.disposed = true;
    for (const { cancel } of [...this.pending.values()]) cancel();
  }
}
