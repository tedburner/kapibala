import { randomUUID } from 'node:crypto';
import type {
  ApprovalChoice,
  ApprovalRequest,
  QuestionRequest,
  QuestionResolution,
} from '@kiturone/kapibala';
import { sanitizeDisplayText } from '@kiturone/kapibala-host/internal';
import { LIMITS, type Notification, type Params } from '../../shared/contracts.js';
import type { Lane } from '../../shared/wire-peer.js';
import type { Workspaces } from '../workspaces.js';
import type { PendingApproval, PendingInteraction, PendingQuestionEntry, Slot } from './types.js';

/** 结算模块回读内核存活与运行态所需的窄接口；由 DesktopSessionKernel 提供，避免结算反向依赖整个宿主。 */
export interface InteractionGateKernel {
  readonly dead: boolean;
  hasSession(sessionId: string): boolean;
  runtimeChanged(): void;
  /** 复查 settling 过渡态并推进收据；与发送、取消入口共用同一实现。 */
  settleIfDone(slot: Slot): void;
}

/** 结算模块用到宿主服务；只开放工作区查询与通知出口，不触碰模型配置或原历史。 */
export interface InteractionGateHost {
  readonly workspaces: Workspaces;
  notify(event: Notification, lane?: Lane): Promise<void>;
}

/**
 * 审批、提问与斜杠命令交互的统一结算点。
 * 前置约束：每个待结算项只被创建它的会话槽位持有，外部只能凭「槽位 + 请求 ID」结算。
 * 失败边界：会话关闭或控制失联时一律按拒绝/不可用收口，超时不续期；结算后的迟到回复直接忽略。
 * 设计取舍：三类待办分表存放，键空间互不重叠，避免一张表的清理误伤另一张表的在途请求。
 */
export class InteractionGate {
  private readonly cards = new Map<string, Notification>();

  /** 仅向重新订阅的本地控制端重放已脱敏卡片，沿用原身份和截止时间。关闭事件与重放同走控制通道。 */
  replayPending(deliver: (event: Notification, lane: Lane) => Promise<void>): void {
    for (const card of this.cards.values()) void deliver(card, 'control').catch(() => {});
  }

  /** 先保存最终投影，再尝试通知。窗口离线不会影响宿主已有的超时和取消处理。 */
  private announce(id: string, card: Notification): void {
    this.cards.set(id, card);
    void this.host.notify(card, 'control').catch(() => {});
  }

  private readonly approvals = new Map<string, PendingApproval>();
  private readonly pendingQuestions = new Map<string, PendingQuestionEntry>();
  private readonly interactions = new Map<string, PendingInteraction>();
  constructor(
    private readonly kernel: InteractionGateKernel,
    private readonly host: InteractionGateHost,
  ) {}

  /** 当前未结算的审批数量；与宿主容量上限共用同一口径。 */
  get approvalCount(): number {
    return this.approvals.size;
  }

  /** 读取一条待结算审批；返回的是内部对象，调用方只应读取其身份字段，不得直接调用 finish。 */
  approval(approvalId: string): PendingApproval | undefined {
    return this.approvals.get(approvalId);
  }

  /** 某槽位名下的全部待结算审批，按创建顺序返回；同一审批向多端投影时都从这里取同一份。 */
  approvalsOf(slot: Slot): readonly PendingApproval[] {
    return [...this.approvals.values()].filter((pending) => pending.slot === slot);
  }

  /** 某槽位名下的全部待回答提问，按创建顺序返回。 */
  questionsOf(slot: Slot): readonly PendingQuestionEntry[] {
    return [...this.pendingQuestions.values()].filter((pending) => pending.slot === slot);
  }

  /**
   * 把模型侧的一次权限请求挂起为待审批。
   * 前置约束：槽位仍在内核登记中且未在关闭；总量到达上限时直接拒绝而不是排队。
   * 失败边界：超时或中止都按 `deny_once` 收口，绝不出现无人处理的悬空请求。
   */
  approve(slot: Slot, request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalChoice> {
    this.kernel.settleIfDone(slot);
    if (
      this.kernel.dead ||
      slot.closing ||
      !this.kernel.hasSession(slot.scope.sessionId) ||
      signal?.aborted ||
      this.approvals.size >= LIMITS.approvals
    )
      return Promise.resolve('deny_once');
    const approvalId = randomUUID();
    const runId =
      slot.run && slot.run.phase !== 'idle'
        ? slot.run.runId
        : request.subagentOrigin
          ? `subagent:${request.subagentOrigin.agentId}`
          : 'background';
    const subagentOrigin = request.subagentOrigin
      ? {
          agentId: request.subagentOrigin.agentId,
          role: request.subagentOrigin.role,
          description:
            sanitizeDisplayText(slot.redact(request.subagentOrigin.description), 400) ||
            request.subagentOrigin.role,
          ...(request.subagentOrigin.childSessionId
            ? { childSessionId: request.subagentOrigin.childSessionId }
            : {}),
          parentSessionId: request.subagentOrigin.parentSessionId,
        }
      : undefined;
    return new Promise((resolve) => {
      const finish = (choice: ApprovalChoice, reason: 'resolved' | 'timeout' | 'aborted') => {
        if (!this.approvals.delete(approvalId)) return;
        this.cards.delete(`approval:${approvalId}`);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.kernel.runtimeChanged();
        if (!this.kernel.dead)
          void this.host
            .notify({ type: 'approval.closed', approvalId, reason }, 'control')
            .catch(() => {});
        resolve(choice);
      };
      const abort = () => finish('deny_once', 'aborted');
      // 超时按拒绝收尾并显式广播 reason，让渲染层能解释「没有审批入口却出现 PERMISSION_DENIED」。
      const timer = setTimeout(() => finish('deny_once', 'timeout'), LIMITS.approvalTimeout);
      const ws = this.host.workspaces.get(slot.scope.workspaceId);
      const projectRuleAllowed = Boolean(request.projectRuleAllowed && ws.trusted);
      const expiresAt = Date.now() + LIMITS.approvalTimeout;
      this.approvals.set(approvalId, {
        approvalId,
        slot,
        runId,
        sessionAllowed: request.sessionAllowed === true,
        projectRuleAllowed,
        expiresAt,
        finish,
      });
      this.kernel.runtimeChanged();
      signal?.addEventListener('abort', abort, { once: true });
      const clampWrites = (writes: readonly string[]): string[] =>
        writes.slice(0, 64).map((w) => slot.redact(w).slice(0, 1024));
      // 建议规则的 resource 必须先脱敏；若脱敏改变了原文（说明混入了凭证/敏感片段）或超长/为空，
      // 则整条省略，既防止敏感串外泄又避免渲染端 Zod 契约校验失败。
      const safeSuggestedRule = (() => {
        if (!request.suggestedRule) return undefined;
        const rawResource = request.suggestedRule.resource;
        const redactedResource = slot.redact(rawResource);
        if (
          redactedResource !== rawResource ||
          redactedResource.length === 0 ||
          redactedResource.length > 512
        ) {
          return undefined;
        }
        return {
          action: slot.redact(request.suggestedRule.action),
          resource: redactedResource,
          maxClass: request.suggestedRule.maxClass,
        };
      })();
      this.announce(`approval:${approvalId}`, {
        type: 'approval.requested',
        workspaceName: ws.name,
        workspaceRoot: ws.root,
        conversationId: slot.handle.conversationId,
        ...slot.scope,
        runId,
        approvalId,
        toolName: slot.redact(request.toolName),
        capabilities: [...(request.capabilities ?? [])],
        description: slot.redact(JSON.stringify(request.input ?? {})).slice(0, 10_000),
        sessionAllowed: request.sessionAllowed === true,
        projectRuleAllowed,
        ...(request.riskClass ? { riskClass: request.riskClass } : {}),
        ...(safeSuggestedRule ? { suggestedRule: safeSuggestedRule } : {}),
        ...(request.impact
          ? {
              impact: {
                writes: clampWrites(request.impact.writes),
                network: request.impact.network,
              },
            }
          : {}),
        ...(request.batchItems && request.batchItems.length > 0
          ? {
              batchItems: request.batchItems.slice(0, 32).map((item) => ({
                id: item.id,
                toolName: slot.redact(item.toolName),
                summary:
                  sanitizeDisplayText(slot.redact(item.summary), 400) || slot.redact(item.toolName),
                impact: {
                  writes: clampWrites(item.impact.writes),
                  network: item.impact.network,
                },
              })),
            }
          : {}),
        expiresAt,
        ...(subagentOrigin ? { subagentOrigin } : {}),
      });
    });
  }

  /**
   * 结算一条待审批。身份或运行 ID 不匹配即视为过期；越权选择在结算前拒绝，不改变原待办。
   * 前置约束：调用方已完成请求参数校验与槽位归属校验。
   */
  settleApproval(slot: Slot, p: Params<'approval.reply'>): void {
    const pending = this.approvals.get(p.approvalId);
    if (!pending || pending.slot !== slot || pending.runId !== p.runId)
      throw new Error('APPROVAL_EXPIRED');
    if (p.choice === 'allow_session' && !pending.sessionAllowed) throw new Error('FORBIDDEN');
    if (p.choice === 'allow_project' && !pending.projectRuleAllowed) {
      throw new Error('FORBIDDEN');
    }
    pending.finish(p.choice, 'resolved');
  }

  /** 回答一条待回答的提问；请求 ID 不属于该槽位时抛 OPERATION_UNKNOWN，不猜测归属。 */
  resolveQuestion(slot: Slot, requestId: string, resolution: QuestionResolution): void {
    const pending = this.pendingQuestions.get(requestId);
    if (!pending || pending.slot !== slot) throw new Error('OPERATION_UNKNOWN');
    pending.finish(resolution, 'resolved');
  }

  /**
   * 把模型侧的一次结构化提问挂起。
   * 前置约束与失败边界同 approve：总量到上限、槽位关闭或已中止时立即返回不可用，不留悬空请求。
   */
  askQuestion(
    slot: Slot,
    request: QuestionRequest,
    signal?: AbortSignal,
  ): Promise<QuestionResolution> {
    this.kernel.settleIfDone(slot);
    if (
      this.kernel.dead ||
      slot.closing ||
      !this.kernel.hasSession(slot.scope.sessionId) ||
      signal?.aborted ||
      this.pendingQuestions.size >= LIMITS.approvals
    ) {
      return Promise.resolve({ status: 'unavailable', answers: {} });
    }
    const requestedId = request.requestId?.trim();
    const requestId =
      requestedId && !this.pendingQuestions.has(requestedId) ? requestedId : randomUUID();
    const runId = slot.run && slot.run.phase !== 'idle' ? slot.run.runId : (request.runId ?? 'run');
    return new Promise((resolve) => {
      const finish = (resolution: QuestionResolution, reason: 'resolved' | 'aborted') => {
        if (!this.pendingQuestions.delete(requestId)) return;
        this.cards.delete(`question:${requestId}`);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (!this.kernel.dead) {
          void this.host
            .notify({ type: 'question.closed', requestId, reason }, 'control')
            .catch(() => {});
        }
        resolve(resolution);
      };
      const abort = () => finish({ status: 'skipped', answers: {} }, 'aborted');
      const timer = setTimeout(abort, LIMITS.approvalTimeout);
      this.pendingQuestions.set(requestId, {
        slot,
        runId,
        finish,
      });
      signal?.addEventListener('abort', abort, { once: true });
      this.announce(`question:${requestId}`, {
        type: 'question.requested',
        ...slot.scope,
        conversationId: slot.handle.conversationId,
        runId,
        requestId,
        ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
        questions: request.questions.map((q) => ({
          id: q.id,
          ...(q.header ? { header: sanitizeDisplayText(slot.redact(q.header), 120) ?? q.id } : {}),
          question: sanitizeDisplayText(slot.redact(q.question), 1_000) ?? q.id,
          ...(q.multiSelect ? { multiSelect: true } : {}),
          options: q.options.map((opt) => ({
            label: sanitizeDisplayText(slot.redact(opt.label), 240) ?? opt.label.slice(0, 240),
            ...(opt.description
              ? {
                  description: sanitizeDisplayText(slot.redact(opt.description), 800) ?? undefined,
                }
              : {}),
          })),
        })),
      });
    });
  }

  /**
   * 斜杠命令的一次对话框往返。与审批共用容量上限，防止命令交互绕过审批限额堆积。
   * 失败边界：超时按 `undefined` 结束并广播 timeout；会话关闭时由 abortSlot 直接完成。
   */
  async requestInteraction(
    slot: Slot,
    kind: 'question' | 'secret' | 'select',
    prompt: string,
    options?: { value: string; label: string }[],
  ): Promise<string | undefined> {
    if (this.kernel.dead || slot.closing || !this.kernel.hasSession(slot.scope.sessionId)) {
      return undefined;
    }
    if (this.interactions.size >= LIMITS.approvals) throw new Error('INTERACTION_LIMIT');
    const requestId = randomUUID();
    const promise = new Promise<string | undefined>((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.interactions.get(requestId);
        if (pending) {
          this.interactions.delete(requestId);
          this.cards.delete(requestId);
          pending.resolve(undefined);
          this.host
            .notify(
              {
                ...slot.scope,
                type: 'interaction.closed',
                requestId,
                reason: 'timeout',
              },
              'control',
            )
            .catch(() => {});
        }
      }, LIMITS.approvalTimeout);
      this.interactions.set(requestId, {
        sessionId: slot.scope.sessionId,
        workspaceId: slot.scope.workspaceId,
        timer,
        resolve,
      });
    });
    this.announce(requestId, {
      ...slot.scope,
      type: 'interaction.requested',
      requestId,
      kind,
      prompt,
      ...(options ? { options } : {}),
    });
    return await promise;
  }

  /** 指定会话是否还有未回复的对话框交互；供回收资格判定，不区分交互种类。 */
  hasInteraction(sessionId: string): boolean {
    for (const pending of this.interactions.values())
      if (pending.sessionId === sessionId) return true;
    return false;
  }

  /** 页面对一次对话框交互的回复；请求不属于该会话或已结束时抛 INTERACTION_UNKNOWN。 */
  replyInteraction(p: Params<'interaction.reply'>): void {
    const pending = this.interactions.get(p.requestId);
    if (!pending || pending.sessionId !== p.sessionId) throw new Error('INTERACTION_UNKNOWN');
    clearTimeout(pending.timer);
    this.interactions.delete(p.requestId);
    this.cards.delete(p.requestId);
    pending.resolve(p.value);
    this.host
      .notify(
        {
          workspaceId: p.workspaceId,
          sessionId: p.sessionId,
          type: 'interaction.closed',
          requestId: p.requestId,
          reason: 'resolved',
        },
        'control',
      )
      .catch(() => {});
  }

  /** 会话关闭前撤销该槽位的全部待办；按拒绝/不可用收口，已结算的条目自然跳过。 */
  abortSlot(slot: Slot): void {
    for (const pending of [...this.approvals.values()])
      if (pending.slot === slot) pending.finish('deny_once', 'aborted');
    for (const pending of [...this.pendingQuestions.values()]) {
      if (pending.slot === slot) {
        pending.finish({ status: 'unavailable', answers: {} }, 'aborted');
      }
    }
    for (const [reqId, pending] of [...this.interactions.entries()]) {
      if (pending.sessionId === slot.scope.sessionId) {
        this.interactions.delete(reqId);
        this.cards.delete(reqId);
        clearTimeout(pending.timer);
        pending.resolve(undefined);
        this.host
          .notify(
            {
              ...slot.scope,
              type: 'interaction.closed',
              requestId: reqId,
              reason: 'aborted',
            },
            'control',
          )
          .catch(() => {});
      }
    }
  }

  /** 控制失联时撤销全部待办；不抛错，失败留给后续的句柄清理统一上报。 */
  abortAll(): void {
    for (const pending of [...this.approvals.values()]) pending.finish('deny_once', 'aborted');
    for (const pending of [...this.pendingQuestions.values()]) {
      pending.finish({ status: 'unavailable', answers: {} }, 'aborted');
    }
    for (const [reqId, pending] of [...this.interactions.entries()]) {
      this.interactions.delete(reqId);
      this.cards.delete(reqId);
      clearTimeout(pending.timer);
      pending.resolve(undefined);
      if (pending.workspaceId) {
        this.host
          .notify(
            {
              workspaceId: pending.workspaceId,
              sessionId: pending.sessionId,
              type: 'interaction.closed',
              requestId: reqId,
              reason: 'aborted',
            },
            'control',
          )
          .catch(() => {});
      }
    }
  }
}
