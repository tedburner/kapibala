/**
 * @fileoverview 桌面端多 Agent 协作审查与跨项目引用统一桥接器。
 *
 * 设计约束：
 * - 从 `desktop-host.ts` 独立拆出以严守单文件行数上限（≤600 行），跨项目引用/拖拽解析委托至 `collaboration-bridge-refs.ts`；
 * - 受限审查启动前自动回收空闲外部子进程槽位，并通过 `collaboration.updated` 广播轻量状态增量。
 */

import { randomUUID } from 'node:crypto';
import { computeProjectKey } from '@kiturone/kapibala';
import {
  type CollaborationReviewService,
  type CollaborationTarget,
  type ExternalSessionService,
  type HostObservabilityHub,
  redactText,
  v0116HostApi,
} from '@kiturone/kapibala-host/internal';
import type {
  DesktopCollaborationRun,
  DesktopInlineCollaborationIntent,
  Notification,
  Output,
  Params,
} from '../shared/contracts.js';
import type { Lane } from '../shared/wire-peer.js';
import {
  handleDesktopReferenceCandidates,
  handleDesktopReferenceRead,
  handleDesktopReferenceReadFile,
  handleDesktopReferenceResolveFiles,
  handleDesktopReferenceSearch,
} from './collaboration-bridge-refs.js';
import type { Workspaces } from './workspaces.js';

const {
  CollaborationError: CollaborationErrorCtor,
  CollaborationReviewService: CollaborationReviewServiceCtor,
  resolveCollaborationSideGitDir,
  runClaudeRestrictedReview,
} = v0116HostApi;

type HostCollaborationRun = Parameters<CollaborationReviewService['ledger']['saveRun']>[0];

/**
 * 自动审查缺少轮前基线、无法界定「本轮改动」时给用户的提示（027 §3.2：不得无基线盲审）。
 * 设计取舍：不点名替代范围——桌面端「未提交变更」会在项目目录内落裸仓、「指定提交」因侧挂仓路径不符而启动失败、
 * 「方案评审」送审的是本轮用户输入而不是模型回复（027 §8 D2 / D6 / D7），把用户引向任何一条都是误导；各范围的真实状态由发布说明披露。
 */
const AUTO_START_MISSING_BASELINE_REASON =
  '审查未能自动启动：缺少轮前基线快照，无法界定「本轮改动」的范围。可调整范围后重新发起。';
/** 自动审查在准备快照或审查者时失败、且拿不到可操作文案时的兜底提示。 */
const AUTO_START_GENERIC_REASON =
  '审查未能自动启动：准备审查快照或审查者失败。可调整范围或审查者后重新发起。';

/**
 * 把自动启动失败的异常换算成面向用户的提示。
 * 类型化协作错误只取其安全文案（内部 message 面向维护者，可能带路径等细节）；桥接层自己抛出的缺基线错误单独措辞；
 * 其余异常（Git、检查点等）的原始文案对用户不可操作，统一换成兜底提示，原始信息仍由调用方写入日志。
 */
function autoStartFailureReason(err: unknown): string {
  const message = err instanceof Error ? err.message : '';
  if (message.startsWith('COLLABORATION_MISSING_BASELINE')) {
    return AUTO_START_MISSING_BASELINE_REASON;
  }
  if (err instanceof CollaborationErrorCtor) {
    return `审查未能自动启动：${err.safeMessage.slice(0, 300)}`;
  }
  if (message.startsWith('COLLABORATION_')) {
    return `审查未能自动启动：${message.replace(/^COLLABORATION_[A-Z_]+:\s*/, '').slice(0, 300)}`;
  }
  return AUTO_START_GENERIC_REASON;
}

/** `DesktopCollaborationBridge` 构造依赖。 */
export interface DesktopCollaborationBridgeDeps {
  readonly workspaces: Workspaces;
  readonly external: ExternalSessionService;
  readonly observability: HostObservabilityHub;
  readonly captureRedactor: (workspaceId: string) => (text: string) => string;
  readonly notify: (notification: Notification, lane: Lane) => Promise<void>;
  readonly dispatchNativeFix?: (input: {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly prompt: string;
  }) => Promise<void>;
}

/** 桌面端协作审查与跨项目引用桥接服务：承载 `CollaborationReviewService` 实例与事件转发。 */
export class DesktopCollaborationBridge {
  private readonly service: CollaborationReviewService;
  private readonly runWorkspaceMap = new Map<string, { workspaceId: string; sessionId: string }>();

  constructor(private readonly deps: DesktopCollaborationBridgeDeps) {
    this.service = new CollaborationReviewServiceCtor({
      homeDir: deps.workspaces.home,
      eventLogger: deps.observability.logger,
      onUpdate: (event) => {
        const meta = this.runWorkspaceMap.get(event.runId);
        if (!meta) return;
        let ws: ReturnType<DesktopCollaborationBridgeDeps['workspaces']['get']>;
        try {
          ws = deps.workspaces.get(meta.workspaceId);
        } catch {
          return;
        }
        const projectKey = computeProjectKey(ws.root);
        const run = this.service.getRun(projectKey, event.runId);
        void deps
          .notify(
            {
              type: 'collaboration.updated',
              workspaceId: meta.workspaceId,
              sessionId: meta.sessionId,
              event: {
                runId: event.runId,
                seq: event.seq,
                version: event.version,
                phase: event.phase,
                round: event.round,
                status: event.status,
                ...(event.pendingAction ? { pendingAction: event.pendingAction } : {}),
                ...(event.summary ? { summary: event.summary } : {}),
                timestamp: event.timestamp,
              },
              ...(run ? { run: run as unknown as DesktopCollaborationRun } : {}),
            },
            'control',
          )
          .catch(() => {});
      },
      runReviewer: async (req) => {
        await deps.external.reclaimIdleSlotForReview(req.run.sessionId).catch(() => {});
        const harness = deps.external
          .listHarnesses()
          .harnesses.find((h) => h.id === req.run.reviewer.id);
        if (!harness || !harness.enabled || !harness.restrictedReview) {
          return {
            status: 'failed',
            reason: harness?.restrictedReviewReason ?? '审查者未启用或未通过无工具受限隔离门禁',
          };
        }
        const res = await runClaudeRestrictedReview({
          def: {
            id: harness.id,
            name: harness.name,
            transport: harness.transport,
            command: harness.command,
            args: harness.args,
            envFrom: harness.envFrom,
            enabled: harness.enabled,
          },
          prompt: req.prompt,
          signal: req.signal,
        });
        if (res.status === 'sandbox_violation') {
          return { status: 'sandbox_violation', reason: res.reason, durationMs: res.durationMs };
        }
        if (res.status === 'timeout') {
          return { status: 'timeout', durationMs: res.durationMs };
        }
        if (res.status !== 'completed') {
          return {
            status: 'failed',
            reason: res.reason ?? '受限审查进程执行失败',
            durationMs: res.durationMs,
          };
        }
        return { status: 'completed', rawOutput: res.rawText, durationMs: res.durationMs };
      },
      dispatchFix: async (req) => {
        const meta = this.runWorkspaceMap.get(req.run.runId);
        if (!meta) return { status: 'failed', reason: '无法定位协作审查所属工作区' };
        const ws = deps.workspaces.get(meta.workspaceId, true);
        const lines = req.selectedFindings.map((f, idx) => {
          const loc = f.lineRange ? `${f.path}:L${f.lineRange.start}-L${f.lineRange.end}` : f.path;
          const note = f.userNote ? `\n  补充说明: ${f.userNote}` : '';
          return `${idx + 1}. [${f.severity}] ${f.title} (${loc})\n  证据: ${f.evidence}${f.suggestion ? `\n  建议: ${f.suggestion}` : ''}${note}`;
        });
        const fixPrompt = `请针对以下已采纳的代码审查问题进行修复（仅处理相关问题，完成后简要说明每项处理结果）：\n\n${lines.join('\n\n')}`;
        if (req.run.executor.kind === 'external') {
          await deps.external.promptSession(
            { sessionId: req.run.sessionId, text: fixPrompt, expectedWorkspaceRoot: ws.root },
            req.signal,
          );
          return { status: 'completed' };
        }
        if (deps.dispatchNativeFix) {
          await deps.dispatchNativeFix({
            workspaceId: meta.workspaceId,
            sessionId: req.run.sessionId,
            prompt: fixPrompt,
          });
          return { status: 'completed' };
        }
        return { status: 'failed', reason: '当前宿主未注册原生修复派发通道' };
      },
    });
  }

  /** 启动时对账未决协作审查账本，将中断态安全收敛为 `awaiting_confirmation`。 */
  reconcileStartupForWorkspace(workspaceRoot: string): void {
    try {
      this.service.reconcileOnStartup(computeProjectKey(workspaceRoot));
    } catch {
      /* 启动对账异常不阻断宿主初始化 */
    }
  }

  handleReferenceCandidates(p: Params<'reference.candidates'>) {
    return handleDesktopReferenceCandidates(this.deps, p);
  }
  handleReferenceSearch(p: Params<'reference.search'>) {
    return handleDesktopReferenceSearch(this.deps, p);
  }
  handleReferenceRead(p: Params<'reference.read'>) {
    return handleDesktopReferenceRead(this.deps, p);
  }
  handleReferenceReadFile(p: Params<'reference.readFile'>) {
    return handleDesktopReferenceReadFile(this.deps, p);
  }
  handleReferenceResolveFiles(p: Params<'reference.resolveFiles'>) {
    return handleDesktopReferenceResolveFiles(this.deps, p);
  }

  /** 从标准化消息视图列表中提取最近一条助手消息正文（供原生会话 `reply_advisory` 方案评审使用）。 */
  extractLastAssistantReply(
    messages: Parameters<typeof v0116HostApi.extractLastAssistantReplyText>[0],
  ): string | undefined {
    return v0116HostApi.extractLastAssistantReplyText(messages);
  }

  /** 处理 `collaboration.start`。 */
  async handleCollaborationStart(
    p: Params<'collaboration.start'>,
  ): Promise<Output<'collaboration.start'>> {
    const ws = this.deps.workspaces.get(p.workspaceId, true);
    const projectKey = computeProjectKey(ws.root);
    let target: CollaborationTarget;
    if (p.target.kind === 'turn_delta') {
      const liveBaseline = p.isExternal
        ? this.deps.external.getActiveTurnBaseline(p.sessionId, ws.root)
        : undefined;
      const baselineTree = p.target.baselineTree ?? liveBaseline?.startTree;
      if (!baselineTree) {
        throw new Error(
          'COLLABORATION_MISSING_BASELINE: 缺少轮前基线快照，请改选未提交变更或指定提交',
        );
      }
      target = {
        kind: 'turn_delta',
        turnId: p.target.turnId ?? liveBaseline?.turnId ?? 'current',
        baselineTree,
        ...(p.target.snapshotTree ? { snapshotTree: p.target.snapshotTree } : {}),
        ...((p.target.skippedUntrackedFiles ?? liveBaseline?.skippedUntrackedFiles)
          ? {
              skippedUntrackedFiles:
                p.target.skippedUntrackedFiles ?? liveBaseline?.skippedUntrackedFiles,
            }
          : {}),
      };
    } else if (p.target.kind === 'commit') {
      target = {
        kind: 'commit',
        commitSha: p.target.commitSha,
        ...(p.target.parentSha ? { parentSha: p.target.parentSha } : {}),
      };
    } else if (p.target.kind === 'reply_advisory') {
      const replyText = p.target.replyText?.trim() ?? '';
      if (!replyText) {
        throw new Error('COLLABORATION_EMPTY_REPLY: 当前轮次无可供评审的助手回复内容');
      }
      target = {
        kind: 'reply_advisory',
        ...(p.target.turnId ? { turnId: p.target.turnId } : {}),
        ...(p.target.messageId ? { messageId: p.target.messageId } : {}),
        replyText,
      };
    } else {
      target = {
        kind: 'uncommitted_changes',
        ...(p.target.baselineTree ? { baselineTree: p.target.baselineTree } : {}),
        ...(p.target.snapshotTree ? { snapshotTree: p.target.snapshotTree } : {}),
      };
    }

    const located = resolveCollaborationSideGitDir({
      projectRoot: ws.root,
      executionRoot: ws.root,
      homeDir: this.deps.workspaces.home,
    });
    const run = await this.service.startRun({
      projectKey,
      sessionId: p.sessionId,
      ...(p.anchorTurnId ? { anchorTurnId: p.anchorTurnId } : {}),
      projectRoot: ws.root,
      executionRoot: ws.root,
      sideGitDir: located.sideGitDir,
      executor: { kind: p.isExternal ? 'external' : 'native', id: p.sessionId },
      reviewer: p.reviewer,
      target,
      taskSummary: redactText(p.taskSummary ?? '代码审查', []),
      ...(p.mode ? { mode: p.mode } : {}),
      ...(p.maxRounds !== undefined ? { maxRounds: p.maxRounds } : {}),
      ...(p.multiReviewCount !== undefined ? { multiReviewCount: p.multiReviewCount } : {}),
      autoFix: !p.isExternal && p.autoFix === true,
      requireChecksPassed: p.requireChecksPassed !== false,
    });
    this.runWorkspaceMap.set(run.runId, { workspaceId: p.workspaceId, sessionId: p.sessionId });
    return { run: run as unknown as DesktopCollaborationRun };
  }

  /**
   * 启动审查，并在启动失败时留下用户可见的失败记录。
   * 前置约束：用于用户可见的发起入口（主轮结算后的自动审查、显式发起）；记录完成后原异常照常抛出，由调用方写日志。
   */
  async startReviewOrRecordFailure(
    p: Params<'collaboration.start'>,
  ): Promise<Output<'collaboration.start'>> {
    try {
      return await this.handleCollaborationStart(p);
    } catch (err) {
      this.recordAutoStartFailure(p, autoStartFailureReason(err));
      throw err;
    }
  }

  /**
   * 把一次未能启动的审查落盘为 `review_failed` 终态运行并广播。
   * 设计取舍：失败发生在宿主创建运行记录之前，宿主侧没有任何痕迹，过去只能静默跳过；这里由桥接层补一条终态运行，
   * 让时间线卡片、`collaboration.get` 与「终止」全部沿用既有语义，重开会话后提示仍在。
   * `target` 按用户请求原样保留，缺基线时不补造树对象；不消耗轮次、不写轮次报告。
   * 失败边界：落盘或广播出错只吞掉，绝不反向影响已结算的主轮；原始错误由调用方写日志。
   */
  recordAutoStartFailure(
    p: Pick<
      Params<'collaboration.start'>,
      | 'workspaceId'
      | 'sessionId'
      | 'isExternal'
      | 'anchorTurnId'
      | 'reviewer'
      | 'target'
      | 'maxRounds'
    >,
    reason: string,
  ): void {
    try {
      const ws = this.deps.workspaces.get(p.workspaceId, true);
      const now = Date.now();
      const run: DesktopCollaborationRun = {
        runId: `collab-${randomUUID().slice(0, 12)}`,
        projectKey: computeProjectKey(ws.root),
        sessionId: p.sessionId,
        ...(p.anchorTurnId ? { anchorTurnId: p.anchorTurnId } : {}),
        executor: { kind: p.isExternal ? 'external' : 'native', id: p.sessionId },
        reviewer: p.reviewer,
        target: p.target,
        mode: 'iterative_review',
        maxRounds: Math.min(3, Math.max(1, p.maxRounds ?? 3)),
        autoFix: false,
        requireChecksPassed: true,
        status: 'review_failed',
        phase: 'capture_baseline',
        validRoundsCompleted: 0,
        currentRound: 1,
        currentAttempt: 1,
        snapshotRefs: [],
        findings: [],
        rounds: [],
        pendingReason: reason.slice(0, 600),
        cancelGeneration: 0,
        version: 1,
        seq: 1,
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      };
      this.service.ledger.saveRun(run as unknown as HostCollaborationRun);
      this.runWorkspaceMap.set(run.runId, { workspaceId: p.workspaceId, sessionId: p.sessionId });
      void this.deps
        .notify(
          {
            type: 'collaboration.updated',
            workspaceId: p.workspaceId,
            sessionId: p.sessionId,
            event: {
              runId: run.runId,
              seq: run.seq,
              version: run.version,
              phase: run.phase,
              round: run.currentRound,
              status: run.status,
              timestamp: run.updatedAt,
            },
            run,
          },
          'control',
        )
        .catch(() => {});
    } catch {
      /* 记录失败不影响主流程；原始错误由调用方写日志。 */
    }
  }

  /** 处理 `collaboration.get`。 */
  handleCollaborationGet(p: Params<'collaboration.get'>): Output<'collaboration.get'> {
    const ws = this.deps.workspaces.get(p.workspaceId, true);
    const projectKey = computeProjectKey(ws.root);
    if (p.runId) {
      const run = this.service.getRun(projectKey, p.runId);
      if (run)
        this.runWorkspaceMap.set(run.runId, {
          workspaceId: p.workspaceId,
          sessionId: run.sessionId,
        });
      return { run: (run as unknown as DesktopCollaborationRun) ?? null };
    }
    const runs = this.service.ledger
      .listRuns(projectKey)
      .filter((r) => !p.sessionId || r.sessionId === p.sessionId);
    for (const r of runs) {
      this.runWorkspaceMap.set(r.runId, { workspaceId: p.workspaceId, sessionId: r.sessionId });
    }
    return {
      run: (runs[0] as unknown as DesktopCollaborationRun) ?? null,
      runs: runs as unknown as DesktopCollaborationRun[],
    };
  }

  /** 处理 `collaboration.report`。 */
  handleCollaborationReport(p: Params<'collaboration.report'>): Output<'collaboration.report'> {
    const ws = this.deps.workspaces.get(p.workspaceId, true);
    const projectKey = computeProjectKey(ws.root);
    const res = this.service.getRoundReport(projectKey, p.runId, p.round, {
      ...(p.cursor !== undefined ? { cursor: p.cursor } : {}),
      ...(p.limit !== undefined ? { limit: p.limit } : {}),
    });
    if (!res) throw new Error('COLLABORATION_REPORT_NOT_FOUND');
    return {
      runId: p.runId,
      round: p.round,
      report: res.report as unknown as Output<'collaboration.report'>['report'],
      ...(res.nextCursor !== undefined ? { nextCursor: res.nextCursor } : {}),
      totalFindings: res.totalFindings,
    };
  }

  /** 处理 `collaboration.resume`。 */
  async handleCollaborationResume(
    p: Params<'collaboration.resume'>,
  ): Promise<Output<'collaboration.resume'>> {
    const ws = this.deps.workspaces.get(p.workspaceId, true);
    const projectKey = computeProjectKey(ws.root);
    const existing = this.service.getRun(projectKey, p.runId);
    if (existing) {
      this.runWorkspaceMap.set(existing.runId, {
        workspaceId: p.workspaceId,
        sessionId: existing.sessionId,
      });
    }
    const run =
      p.action === 'update_finding_dispositions'
        ? await this.service.updateFindingDispositions({
            projectKey,
            runId: p.runId,
            expectedVersion: p.expectedVersion,
            updates: p.findingDispositions ?? [],
          })
        : await this.service.resumeRun({
            projectKey,
            runId: p.runId,
            expectedVersion: p.expectedVersion,
            action: p.action,
            ...(p.findingDispositions ? { findingDispositions: p.findingDispositions } : {}),
            ...(p.selectedFindingIds ? { selectedFindingIds: p.selectedFindingIds } : {}),
          });
    return { run: run as unknown as DesktopCollaborationRun };
  }

  /** 处理 `collaboration.cancel`。 */
  async handleCollaborationCancel(
    p: Params<'collaboration.cancel'>,
  ): Promise<Output<'collaboration.cancel'>> {
    const ws = this.deps.workspaces.get(p.workspaceId, true);
    const projectKey = computeProjectKey(ws.root);
    const run = await this.service.cancelRun(projectKey, p.runId);
    return { run: run as unknown as DesktopCollaborationRun };
  }

  /** 为 `external.open` / `external.prompt` 构造原子串联回调：主轮成功结算后自动启动受限审查。 */
  createExternalTurnSettledReviewer(input: {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly promptText: string;
    readonly intent: DesktopInlineCollaborationIntent;
  }): (outcome: {
    readonly status: 'completed' | 'aborted' | 'failed';
    readonly turnId: string;
    readonly baselineTree?: string;
    readonly snapshotTree?: string;
    readonly skippedUntrackedFiles?: readonly string[];
    readonly assistantReply?: string;
  }) => Promise<void> {
    return async (outcome) => {
      if (outcome.status !== 'completed') return;
      const targetKind = input.intent.targetKind ?? 'turn_delta';
      if (targetKind === 'turn_delta' && !outcome.baselineTree) {
        // 缺轮前基线就无法界定本轮净改动，宿主侧没有可登记的运行，这里直接留下可见的失败记录。
        this.recordAutoStartFailure(
          {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            isExternal: true,
            anchorTurnId: outcome.turnId,
            reviewer: input.intent.reviewer,
            target: { kind: 'turn_delta', turnId: outcome.turnId },
            ...(input.intent.maxRounds !== undefined ? { maxRounds: input.intent.maxRounds } : {}),
          },
          AUTO_START_MISSING_BASELINE_REASON,
        );
        return;
      }
      await this.startReviewOrRecordFailure({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        isExternal: true,
        anchorTurnId: outcome.turnId,
        reviewer: input.intent.reviewer,
        target:
          targetKind === 'commit' && input.intent.commitSha
            ? { kind: 'commit', commitSha: input.intent.commitSha }
            : targetKind === 'reply_advisory'
              ? {
                  kind: 'reply_advisory',
                  turnId: outcome.turnId,
                  replyText: outcome.assistantReply ?? '',
                }
              : targetKind === 'uncommitted_changes'
                ? { kind: 'uncommitted_changes' }
                : {
                    kind: 'turn_delta',
                    turnId: outcome.turnId,
                    baselineTree: outcome.baselineTree,
                    ...(outcome.snapshotTree ? { snapshotTree: outcome.snapshotTree } : {}),
                    ...(outcome.skippedUntrackedFiles
                      ? { skippedUntrackedFiles: [...outcome.skippedUntrackedFiles] }
                      : {}),
                  },
        taskSummary: input.promptText.slice(0, 2000),
        mode:
          input.intent.action === 'multi_review'
            ? 'fixed_snapshot_multi_review'
            : 'iterative_review',
        ...(input.intent.maxRounds !== undefined ? { maxRounds: input.intent.maxRounds } : {}),
        ...(input.intent.multiReviewCount !== undefined
          ? { multiReviewCount: input.intent.multiReviewCount }
          : {}),
        autoFix: false,
        ...(input.intent.requireChecksPassed !== undefined
          ? { requireChecksPassed: input.intent.requireChecksPassed }
          : {}),
      }).catch((err) => {
        this.deps.observability.logger
          ?.record({
            level: 'warn',
            domain: 'host.collaboration',
            event: 'collaboration.review_started',
            sessionId: input.sessionId,
            fields: {
              status: 'failed',
              reason: err instanceof Error ? err.message.slice(0, 160) : 'auto_start_failed',
            },
          })
          .catch(() => {});
      });
    };
  }
}
