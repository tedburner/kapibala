import { randomUUID } from 'node:crypto';
import type {
  ApprovalChannel,
  QuestionHandler,
  WorkspaceLeaseCoordinator,
} from '@kiturone/kapibala';
import type { ManagedHostSession, createManagedSession } from '@kiturone/kapibala-host/host';
import type { WorktreeService } from '@kiturone/kapibala-host/internal';
import { LIMITS } from '../../shared/contracts.js';
import { evaluateNativeApprovalWithAutoReview } from '../auto-review-wire.js';
import { LatestSnapshot } from '../latest-snapshot.js';
import type { InteractionGate } from './interaction-gate.js';
import type { SessionKernelHost, SessionOrigin, SessionWorktreeRequest, Slot } from './types.js';

/** 一次打开请求的完整参数；在准入、回收与装配之间原样传递。 */
export interface OpenArgs {
  readonly workspaceId: string;
  readonly conversationId?: string;
  readonly initialProfileId?: string;
  readonly worktree?: SessionWorktreeRequest;
  readonly origin: SessionOrigin;
}

/** 装配新槽位时要回到内核的入口；装配器不持有内核实例。 */
export interface SlotAssemblyHooks {
  /** 内核是否已失联；失联后刚建好的句柄立即释放。 */
  dead(): boolean;
  /** 运行账本的续跑与空闲判定：装配器构造早于账本挂载，所以经回调延迟取用。 */
  runs(): {
    autoResume(slot: Slot, input: string, signal: AbortSignal): Promise<void>;
    isIdle(slot: Slot): boolean;
  };
  inspectionChanged(slot: Slot): void;
  runtimeChanged(): void;
}

/**
 * 会话装配器：把宿主服务组装成一个可登记的槽位。
 * 前置约束：调用方已完成查表、预占与容量判定，传入的 conversationId 此刻没有在途或已登记的槽位。
 * 失败边界：托管会话创建失败时回收本次分配的 Worktree；失联后释放刚建好的句柄并抛 HOST_UNAVAILABLE。
 * 设计取舍：装配器只负责造出槽位，登记、归属与回收计时交还内核，本地与远程打开因此共用同一条装配路径。
 */
export class SlotAssembler {
  constructor(
    private readonly host: SessionKernelHost,
    private readonly create: typeof createManagedSession,
    private readonly interactions: InteractionGate,
    private readonly leases: WorkspaceLeaseCoordinator,
    private readonly hooks: SlotAssemblyHooks,
  ) {}

  open(args: OpenArgs): Promise<Slot> {
    return this.assembleSlot(args);
  }

  private async assembleSlot(args: OpenArgs): Promise<Slot> {
    const workspace = this.host.workspaces.get(args.workspaceId, true);
    const scope = { workspaceId: args.workspaceId, sessionId: randomUUID() };
    const slotRef: { current?: Slot } = {};
    const approvalChannel: ApprovalChannel = {
      requestApproval: async (request, signal) => {
        if (!slotRef.current) return 'deny_once';
        const slot = slotRef.current;
        if (!request.autoReview?.eligible) return this.interactions.approve(slot, request, signal);
        const autoDecision = await evaluateNativeApprovalWithAutoReview({
          request,
          homeDir: this.host.workspaces.home,
          sessionId: scope.sessionId,
          logger: this.host.observability.logger,
          unattended: !slot.run || slot.run.runId === slot.watchRunId || !!request.subagentOrigin,
          redact: slot.redact,
          onDecision: (decision, layer, rule) => {
            if (request.callId && !request.subagentOrigin)
              void this.host
                .notify(
                  {
                    type: 'approval.reviewed',
                    ...scope,
                    conversationId: slot.handle.conversationId,
                    callId: request.callId,
                    decision,
                    layer,
                    rule,
                  },
                  'control',
                )
                .catch(() => {});
          },
          signal,
        });
        if (autoDecision) return autoDecision;
        if (slotRef.current) this.host.projectTools?.attention(slotRef.current);
        return this.interactions.approve(slotRef.current, request, signal);
      },
    };
    const questionHandler: QuestionHandler = (request, signal) =>
      slotRef.current
        ? this.interactions.askQuestion(slotRef.current, request, signal)
        : Promise.resolve({ status: 'unavailable', answers: {} });
    let allocatedWorktree: Awaited<ReturnType<WorktreeService['create']>> | undefined;
    if (args.conversationId === undefined && args.worktree?.enabled) {
      allocatedWorktree = await this.host.worktrees.create({
        projectRoot: workspace.root,
        ...(args.worktree.branch ? { branch: args.worktree.branch } : {}),
        ...(args.worktree.baseRef ? { baseRef: args.worktree.baseRef } : {}),
      });
    }
    let handle: ManagedHostSession;
    try {
      handle = await this.create({
        boardScheduler: this.host.projectTools?.getBoardScheduler(workspace.root),
        projectRoot: workspace.root,
        workspaceRoot: allocatedWorktree ? allocatedWorktree.binding.worktreePath : workspace.root,
        ...(allocatedWorktree ? { worktree: allocatedWorktree.binding } : {}),
        checkpoints: this.host.checkpoints,
        worktrees: this.host.worktrees,
        getExternal: () => this.host.external,
        executionCoordinator: this.host.executionCoordinator,
        observability: this.host.observability,
        blobStore: this.host.blobStore,
        process: 'agent-host',
        homeDirectory: this.host.workspaces.home,
        conversationId: args.conversationId,
        initialProfileId: args.initialProfileId,
        approvalChannel,
        questionHandler,
        leaseCoordinator: this.leases,
        maxReadBytes: LIMITS.history,
        // 监视终态通知只携带身份与状态：窗口在后台时由主进程转成系统通知。
        onWatchEvent: (notification) => {
          if (this.hooks.dead()) return;
          void this.host
            .notify(
              {
                type: 'watch.triggered',
                sessionId: scope.sessionId,
                watchId: notification.watchId,
                kind: notification.kind,
                state: notification.state,
              },
              'control',
            )
            .catch(() => {});
        },
        isHostIdle: () => {
          const current = slotRef.current;
          return current ? this.hooks.runs().isIdle(current) : false;
        },
        onAutoResume: (input, signal) =>
          slotRef.current
            ? this.hooks.runs().autoResume(slotRef.current, input, signal)
            : Promise.resolve(),
      });
    } catch (assembleErr) {
      if (allocatedWorktree) {
        await this.host.worktrees
          .remove({ id: allocatedWorktree.record.id, force: true })
          .catch(() => {});
      }
      throw assembleErr;
    }
    if (this.hooks.dead()) {
      await handle.dispose();
      if (allocatedWorktree) {
        await this.host.worktrees
          .remove({ id: allocatedWorktree.record.id, force: true })
          .catch(() => {});
      }
      throw new Error('HOST_UNAVAILABLE');
    }
    const slot: Slot = {
      scope,
      handle,
      redact: this.host.settings.captureRedactor(args.workspaceId),
      inspectionRevision: 0,
    };
    slotRef.current = slot;
    this.host.projectTools?.bind(slot);
    const owned = slot;
    slot.inspectionStream = new LatestSnapshot(
      (subscriptionId, snapshot) =>
        this.host.notify(
          {
            type: 'session.inspectionChanged',
            ...scope,
            subscriptionId,
            snapshot,
          },
          'data',
        ),
      (subscriptionId) => {
        if (!this.hooks.dead())
          void this.host
            .notify(
              {
                type: 'session.inspectionInvalidated',
                ...scope,
                subscriptionId,
              },
              'control',
            )
            .catch(() => {});
      },
    );
    slot.stopTimeline = this.host.timeline?.attach(slot);
    slot.stopInspection = handle.subscribeInspection(() => this.hooks.inspectionChanged(owned));
    slot.stopWatches = handle.subscribeWatches(() => this.hooks.runtimeChanged());
    return slot;
  }
}
