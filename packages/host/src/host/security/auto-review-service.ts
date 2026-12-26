/**
 * @fileoverview 宿主层两层式 AI 审批风险守卫编排服务（`AutoReviewService`）。
 *
 * 设计约束：
 * - 串接 Layer 1 确定性底线 + 隐私脱敏 + Layer 2 只读副模型裁决（含 fallback 链）+ 永久审计日志；
 * - 外部代理审批请求直接返回 `ask_user`，绝不跨信任域放行。
 */

import {
  type AutoReviewFloorInput,
  type AutoReviewJudgeDecision,
  type AutoReviewJudgeInvoker,
  type EventLogger,
  evaluateAutoReviewFloor,
  evaluateAutoReviewJudge,
} from '@kiturone/kapibala';
import { redactText } from '../redaction.js';

/** 宿主两层式守卫评估输入。 */
export interface HostAutoReviewEvaluateInput extends AutoReviewFloorInput {
  readonly sessionId?: string;
  readonly taskSummary?: string;
  /** 不可信的调用参数，不得当作用户任务指令。 */
  readonly invocationDetails?: string;
  readonly callId?: string;
  readonly knownSecrets?: readonly string[];
}

/** 宿主两层式守卫最终裁决结果。 */
export interface HostAutoReviewResult {
  readonly decision: AutoReviewJudgeDecision;
  readonly layer: 'floor' | 'judge';
  readonly ruleId: string;
  readonly reason: string;
  readonly durationMs: number;
  readonly fallbackUsed: boolean;
}

/** `HostAutoReviewService` 构造选项。 */
export interface HostAutoReviewServiceOptions {
  readonly enabled: boolean;
  readonly invokeJudge?: AutoReviewJudgeInvoker;
  readonly fallbackInvokers?: readonly AutoReviewJudgeInvoker[];
  readonly timeoutMs?: number;
  readonly logger?: EventLogger;
}

/**
 * 宿主层两层式 AI 审批风险守卫服务。
 */
export class HostAutoReviewService {
  private readonly options: HostAutoReviewServiceOptions;

  constructor(options: HostAutoReviewServiceOptions) {
    this.options = options;
  }

  /**
   * 对单次内置工具调用执行两层式安全评估并记录脱敏审计事件。
   */
  async evaluate(input: HostAutoReviewEvaluateInput): Promise<HostAutoReviewResult> {
    const startedAt = Date.now();

    if (!this.options.enabled) {
      return {
        decision: 'ask_user',
        layer: 'floor',
        ruleId: 'disabled',
        reason: 'Auto-Review 守卫未开启',
        durationMs: 0,
        fallbackUsed: false,
      };
    }

    if (input.isExternalAgent) {
      const result: HostAutoReviewResult = {
        decision: 'ask_user',
        layer: 'floor',
        ruleId: 'external_trust_boundary',
        reason: '外部代理请求维持独立信任域，交由人工审批',
        durationMs: Date.now() - startedAt,
        fallbackUsed: false,
      };
      this.recordAudit(input, result);
      return result;
    }

    const floor = evaluateAutoReviewFloor(input);
    if (floor.verdict === 'allow' || floor.verdict === 'deny') {
      const result: HostAutoReviewResult = {
        decision: floor.verdict,
        layer: 'floor',
        ruleId: floor.ruleId,
        reason: floor.reason,
        durationMs: Date.now() - startedAt,
        fallbackUsed: false,
      };
      this.recordAudit(input, result);
      return result;
    }

    const invokers = [
      ...(this.options.invokeJudge ? [this.options.invokeJudge] : []),
      ...(this.options.fallbackInvokers ?? []),
    ];
    if (invokers.length === 0) {
      const result: HostAutoReviewResult = {
        decision: 'ask_user',
        layer: 'judge',
        ruleId: 'no_judge_configured',
        reason: '未配置可用的只读副模型，已回落人工审批',
        durationMs: Date.now() - startedAt,
        fallbackUsed: false,
      };
      this.recordAudit(input, result);
      return result;
    }

    const secrets = input.knownSecrets ?? [];
    const redactedSummary = redactText(
      [
        input.command ? `command=${input.command}` : '',
        input.invocationDetails && !input.command ? input.invocationDetails : '',
        input.targetPath ? `path=${input.targetPath}` : '',
      ]
        .filter(Boolean)
        .join(' '),
      secrets,
    );
    if (redactedSummary.length > 1200) {
      const result = {
        decision: 'ask_user',
        layer: 'judge',
        ruleId: 'incomplete_summary',
        reason: '摘要超出复核预算，需人工审批',
        durationMs: Date.now() - startedAt,
        fallbackUsed: false,
      } as const;
      this.recordAudit(input, result);
      return result;
    }
    const taskSummary = input.taskSummary ? redactText(input.taskSummary, secrets) : undefined;

    let fallbackUsed = false;
    let judgeOutput = await evaluateAutoReviewJudge(
      {
        toolName: input.toolName,
        redactedSummary: redactedSummary || input.toolName,
        runMode: input.runMode,
        ...(taskSummary ? { taskSummary } : {}),
      },
      invokers[0]!,
      { timeoutMs: this.options.timeoutMs },
    );

    // 主副模型不可用/超时时顺序尝试 fallback 链
    for (let i = 1; i < invokers.length && judgeOutput.decision === 'ask_user'; i += 1) {
      if (!judgeOutput.reason.includes('超时') && !judgeOutput.reason.includes('不可用')) break;
      fallbackUsed = true;
      judgeOutput = await evaluateAutoReviewJudge(
        {
          toolName: input.toolName,
          redactedSummary: redactedSummary || input.toolName,
          runMode: input.runMode,
          ...(taskSummary ? { taskSummary } : {}),
        },
        invokers[i]!,
        { timeoutMs: this.options.timeoutMs },
      );
    }

    const result: HostAutoReviewResult = {
      decision: judgeOutput.decision,
      layer: 'judge',
      ruleId: floor.ruleId,
      reason: judgeOutput.reason,
      durationMs: Date.now() - startedAt,
      fallbackUsed,
    };
    this.recordAudit(input, result);
    return result;
  }

  private recordAudit(input: HostAutoReviewEvaluateInput, result: HostAutoReviewResult): void {
    void this.options.logger
      ?.recordAudit({
        level: result.decision === 'deny' ? 'warn' : 'info',
        domain: 'host.security',
        event: 'permission.auto_review_decided',
        toolUseId: input.callId,
        sessionId: input.sessionId ?? 'host',
        fields: {
          layer: result.layer,
          decision: result.decision,
          ruleId: result.ruleId,
          runMode: input.runMode,
          durationMs: result.durationMs,
          fallbackUsed: result.fallbackUsed,
        },
      })
      .catch(() => {});
  }
}
