import { randomUUID } from 'node:crypto';
import { type PlanReviewDecision, resolveSessionProject } from '@kiturone/kapibala';
import {
  type BoardScheduler,
  type BoardSessionDispatcher,
  type HostObservabilityHub,
  LspDiagnosticsStore,
} from '@kiturone/kapibala-host/host';
import { v0116HostApi } from '@kiturone/kapibala-host/internal';
import type { Output, Params } from '../shared/contracts.js';
import { DesktopV0119Service } from './handlers/project-boards.js';
import type { DesktopSessionKernel } from './session-kernel/session-kernel.js';
import type { Slot } from './session-kernel/types.js';
import type { Workspaces } from './workspaces.js';

type View = Output<'project.tools'>;
type Pending = { plan: NonNullable<View['plan']>; finish: (decision: PlanReviewDecision) => void };

/** 本机工作台只接收受信工作区 ID。会话、执行根、计划挑战与运行收据都在宿主内关联。 */
export class ProjectTools extends DesktopV0119Service {
  private readonly reviews = new Map<string, Pending>();
  private readonly listeners = new Map<string, () => void>();
  private stopped = false;
  constructor(
    private spaces: Workspaces,
    observability: HostObservabilityHub,
    private kernel: () => DesktopSessionKernel,
    private notify: (workspaceId: string) => void,
  ) {
    super({
      homeDirectory: spaces.home,
      observability,
      dispatcherForRoot: (root) => this.dispatcher(root),
      onBoardChange: (root, scheduler) => this.changed(root, scheduler),
    });
  }
  private workspace(root: string) {
    const workspace = this.spaces.list().find((w) => w.root === root && w.trusted);
    if (!workspace || this.stopped) throw new Error('WORKSPACE_UNAVAILABLE');
    return this.spaces.get(workspace.id, true);
  }
  private changed(root: string, scheduler: BoardScheduler) {
    if (this.stopped) return;
    try {
      this.notify(this.workspace(root).id);
      for (const { board } of scheduler.listBoards())
        if (board.autoClaim) void scheduler.tickAutoClaim(board.id).catch(() => {});
    } catch {
      /* 工作区已撤权，停止调度。 */
    }
  }
  /** 运行准入仍由统一账本裁决。卡片代替前台视图持有运行，确认落盘后才提交验收。 */
  private dispatcher(root: string): BoardSessionDispatcher {
    const pending = new Map<string, { slot: Slot; runId: string }>();
    const launch = async (input: string, useWorktree: boolean, conversationId?: string) => {
      const workspace = this.workspace(root);
      const kernel = this.kernel();
      const opened = await kernel.open(
        workspace.id,
        conversationId,
        undefined,
        useWorktree ? { enabled: true } : undefined,
      );
      const slot = kernel.slot(opened);
      const receipt = await kernel.runs.start(
        { ...slot.scope, input, operationId: randomUUID() },
        undefined,
        { requireLocalView: false },
      );
      pending.set(slot.handle.conversationId, { slot, runId: receipt.runId });
      return { sessionId: slot.handle.conversationId };
    };
    return {
      startCardSession: ({ board, agent, taskPrompt, useWorktree }) => {
        if (board.workspaceRoot !== root || agent !== 'native')
          throw new Error('DISPATCH_UNAVAILABLE');
        return launch(taskPrompt, useWorktree);
      },
      sendToCardSession: async ({ sessionId, text, board }) => {
        if (board.workspaceRoot !== root) throw new Error('FORBIDDEN');
        await launch(text, false, sessionId);
      },
      committed: (sessionId, cardId, accepted) => {
        const run = pending.get(sessionId);
        pending.delete(sessionId);
        if (!run) return;
        const { slot, runId } = run;
        if (!accepted) {
          this.kernel().runs.cancel(slot, runId);
          return;
        }
        const scheduler = this.getBoardScheduler(root);
        void slot.running
          ?.then(() => {
            if (this.stopped || slot.run?.runId !== runId) return;
            const messages = slot.handle.snapshot().messages;
            const reply = v0116HostApi.extractLastAssistantReplyText(
              messages.slice(messages.map((m) => m.role).lastIndexOf('user') + 1),
            );
            if (slot.run.result === 'completed' && reply)
              scheduler.submitCardForReview(cardId, slot.redact(reply), sessionId);
            else scheduler.markCardNeedsYou(cardId, '运行未完成，请打开会话检查');
          })
          .catch(() => scheduler.markCardNeedsYou(cardId, '回合结算失败'));
      },
    };
  }
  /** 只有受控本地入口可以接受计划。窗口切换后通过请求 ID 恢复，取消或断开使旧请求过期。 */
  bind(slot: Slot) {
    const session = slot.handle.session;
    const { sessionId, workspaceId } = slot.scope;
    if (!session?.setPlanReviewHandler) return;
    session.setPlanReviewHandler(
      (submission, signal) =>
        new Promise((resolve) => {
          const cancel = () => finish({ decision: 'cancel' });
          const finish = (decision: PlanReviewDecision) => {
            signal?.removeEventListener('abort', cancel);
            this.reviews.delete(sessionId);
            resolve(decision);
            this.notify(workspaceId);
          };
          if (signal?.aborted || this.stopped || slot.remoteRunId || slot.watchRunId) {
            cancel();
            return;
          }
          const plan = {
            requestId: randomUUID(),
            title: slot.redact(submission.title),
            summary: slot.redact(submission.summary),
            planMarkdown: slot.redact(submission.planMarkdown),
          };
          this.reviews.set(sessionId, { plan, finish });
          signal?.addEventListener('abort', cancel, { once: true });
          this.attention(slot);
          this.notify(workspaceId);
        }),
    );
  }
  /** 无前台视图的看板运行等待用户时仍占 WIP，直到原回合结束。 */
  attention(slot: Slot) {
    const root = this.spaces.get(slot.scope.workspaceId, true).root;
    const scheduler = this.getBoardScheduler(root);
    for (const view of scheduler.listBoards())
      for (const card of view.cards)
        if (card.column === 'doing' && card.sessionId === slot.handle.conversationId)
          scheduler.markCardNeedsYou(card.id, '等待用户处理');
  }
  async handle({ workspaceId, sessionId, action: a }: Params<'project.tools'>): Promise<View> {
    const { root } = this.spaces.get(workspaceId, true);
    const slot = sessionId ? this.kernel().slot({ workspaceId, sessionId }) : undefined;
    const redact = slot?.redact ?? ((text: string) => text);
    const execution = slot?.handle.session.workspaceRoot ?? root;
    const diagnostics = LspDiagnosticsStore.forRoot(execution);
    if (!this.listeners.has(execution))
      this.listeners.set(
        execution,
        diagnostics.subscribe(() => this.notify(workspaceId)),
      );
    const index = this.getMemoryIndex(root);
    const scheduler = this.getBoardScheduler(root);
    const first = scheduler.listBoards()[0];
    const check = <T>(result: { ok: true; value: T } | { ok: false; message: string }): T => {
      if (!result.ok) throw new Error(result.message);
      return result.value;
    };
    let memory: View['memory'];
    switch (a.type) {
      case 'read':
        break;
      case 'rebuild':
      case 'stats': {
        const { available, sessionCount, turnCount, noteCount } = await index.background(
          a.type === 'stats' ? 'sync' : 'rebuild',
          [],
        );
        memory = { available, sessionCount, turnCount, noteCount };
        break;
      }
      case 'review': {
        const request = sessionId && this.reviews.get(sessionId);
        if (!request || request.plan.requestId !== a.requestId)
          throw new Error('PLAN_REVIEW_EXPIRED');
        request.finish({ decision: a.decision, feedback: a.feedback, revisedPlan: a.revisedPlan });
        break;
      }
      case 'createBoard':
        if (!first)
          check(
            scheduler.createBoard({
              name: '项目看板',
              projectKey: resolveSessionProject(root, 'exact').projectKey,
              workspaceRoot: root,
              defaultWorktree: a.worktree,
            }),
          );
        break;
      default: {
        if (!first) throw new Error('BOARD_NOT_FOUND');
        const boardId = first.board.id;
        if ('cardId' in a && !first.cards.some((c) => c.id === a.cardId))
          throw new Error('CARD_NOT_FOUND');
        switch (a.type) {
          case 'settings':
            check(scheduler.updateBoard(boardId, a));
            break;
          case 'create': {
            const card = check(
              scheduler.createCard({
                boardId,
                title: a.title,
                body: a.body,
                readiness: a.dispatchNow ? 'ready' : 'draft',
              }),
            );
            if (a.dispatchNow) check(await scheduler.claimCard(card.id));
            break;
          }
          case 'ready':
            check(scheduler.updateCard(a.cardId, { readiness: a.readiness }));
            break;
          case 'claim':
            check(await scheduler.claimCard(a.cardId, { allowDraftManual: true }));
            break;
          case 'accept':
            check(scheduler.acceptCard(a.cardId));
            break;
          case 'reject':
            check(await scheduler.rejectReviewCard(a.cardId, a.feedback));
            break;
        }
      }
    }
    const view = scheduler.listBoards()[0];
    const { errorCount, warningCount, files } = diagnostics.snapshot();
    return {
      capabilities: [
        'boards',
        'plan_mode',
        'lsp_query',
        index.isAvailable() ? 'sqlite_memory_index' : 'text',
      ],
      memory,
      mode: slot?.handle.configuration().mode,
      plan: sessionId ? this.reviews.get(sessionId)?.plan : undefined,
      diagnostics: {
        errorCount,
        warningCount,
        items: files
          .flatMap((f) =>
            f.diagnostics.map((d) => ({
              file: f.relativePath,
              line: d.line,
              column: d.character,
              severity: d.severity === 'information' ? ('info' as const) : d.severity,
              message: redact(d.message),
            })),
          )
          .slice(0, 200),
      },
      board: view
        ? {
            boardName: view.board.name,
            parallel: view.board.parallel,
            autoClaim: view.board.autoClaim,
            defaultWorktree: view.board.defaultWorktree,
            availableWipSlots: view.counts.availableWipSlots,
            cards: view.cards.map((c) => ({
              id: c.id,
              title: redact(c.title),
              body: redact(c.body),
              column: c.column,
              priority: c.priority,
              readiness: c.readiness,
              sessionId: c.sessionId,
              swarmRunId: c.swarmRunId,
              runStatus: c.runStatus,
              needsYou: c.needsYou,
              error: c.error,
              lastReply: c.lastReply,
              blockedByCount: scheduler.getUnmetDependencies(c).length,
            })),
          }
        : undefined,
    };
  }
  override close() {
    this.stopped = true;
    for (const p of this.reviews.values()) p.finish({ decision: 'cancel' });
    for (const off of this.listeners.values()) off();
    this.listeners.clear();
    super.close();
  }
}
