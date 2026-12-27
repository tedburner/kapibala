import { createHash, randomUUID } from 'node:crypto';
import type { ImageBlock } from '@kiturone/kapibala';
import type { ManagedHostSession } from '@kiturone/kapibala-host/host';
import { v0116HostApi, withTurnModelBinding } from '@kiturone/kapibala-host/internal';
import { REMOTE_LIMITS } from '@kiturone/kapibala-protocol/remote';
import { LIMITS, type Notification, type RunReceipt } from '../../shared/contracts.js';
import { safeError } from '../../shared/rpc.js';
import type { Lane } from '../../shared/wire-peer.js';
import type { SettingsService } from '../settings-service.js';
import type { Workspaces } from '../workspaces.js';
import type { OperationEntry, Scope, Slot, StartRequest } from './types.js';

/** 账本回读内核状态所需的窄接口；由 DesktopSessionKernel 提供。 */
export interface RunLedgerKernel {
  readonly dead: boolean;
  slot(scope: Scope): Slot;
  /** 不做归属校验的登记读取；回执查重先于槽位归属检查。 */
  session(sessionId: string): Slot | undefined;
  counts(): { readonly runs: number };
  runtimeChanged(): void;
  inspectionChanged(slot: Slot): void;
}

/** 账本用到的宿主服务：只开放工作区校验、脱敏与通知出口。 */
export interface RunLedgerHost {
  readonly workspaces: Workspaces;
  readonly settings: SettingsService;
  notify(event: Notification, lane?: Lane): Promise<void>;
}

/**
 * 运行回执账本：统一的运行准入、收据生命周期与发送幂等记录。
 * 前置约束：所有启动入口（页面发送、重试、技能直发、监视续跑）都从这里进入，运行上限只在这里判定。
 * 失败边界：忙碌、展示未就绪、容量或幂等冲突都在追加消息前抛出；运行中的失败只落到收据，不影响下一次准入。
 * 设计取舍：幂等记录只淘汰已收口的终态，在途与结果未明的记录一律保留，宁可拒绝新发送也不让重放被当作新请求。
 */
export class RunLedger {
  private readonly operations = new Map<string, OperationEntry>();
  constructor(
    private readonly kernel: RunLedgerKernel,
    private readonly host: RunLedgerHost,
  ) {}

  /** 当前保留的幂等记录数；与宿主容量上限共用同一口径。 */
  get size(): number {
    return this.operations.size;
  }

  /** 按操作 ID 读取回执副本；用于网络中断后的结果确认，不暴露内部记录。 */
  findRemote(scope: string, digest?: string): RunReceipt | undefined {
    const entry = this.operations.get(`remote:${scope}`);
    if (entry && digest !== undefined && entry.digest !== digest)
      throw new Error('OPERATION_CONFLICT');
    return entry ? { ...entry.receipt } : undefined;
  }

  /**
   * 启动一次运行并登记幂等记录。
   * 前置约束：新操作要求槽位已存在；`execute` 只替换执行体，不豁免视图就绪检查。
   * 失败边界：同 ID 不同参数返回 OPERATION_CONFLICT，会话忙碌返回 SESSION_BUSY，额度不足在执行前返回对应上限错误。
   * 设计取舍：回执独立于槽位生命周期——回收槽位不淘汰回执，同一操作在回收后重放仍被识别为重放而不是新发送。
   *   远程发起的运行用自己的订阅充当展示就绪判据，因此可以显式关闭本地视图检查（`requireLocalView`）；
   *   看板运行由项目调度器持有独立的回执与审批入口，其余本地交互仍要求前台视图已安装。
   */
  async start(
    p: StartRequest,
    execute?: (handle: ManagedHostSession) => Promise<void>,
    options?: { requireLocalView?: boolean; remote?: { scope: string; digest: string } },
  ): Promise<RunReceipt> {
    this.host.workspaces.get(p.workspaceId, true);
    // 单轮绑定只取模型 ID 入摘要：Provider 实例与凭据不序列化，也不进入任何持久或日志路径。
    const key = options?.remote ? `remote:${options.remote.scope}` : `local:${p.operationId}`;
    const digest =
      options?.remote?.digest ??
      createHash('sha256')
        .update(JSON.stringify({ ...p, turnModelBinding: p.turnModelBinding?.profile.id }))
        .digest('hex');
    // 查重先于槽位归属检查：回执不随槽位生命周期结束，槽位被回收后同一操作的重放仍返回原结果。
    const known = this.operations.get(key);
    if (known) {
      if (known.digest !== digest) throw new Error('OPERATION_CONFLICT');
      const registered = this.kernel.session(p.sessionId);
      if (registered && registered.scope.workspaceId === p.workspaceId)
        this.settleIfDone(registered);
      return known.pending ? await known.pending : { ...known.receipt };
    }
    const slot = this.kernel.slot(p);
    this.settleIfDone(slot);
    if (slot.cleanupFailed) throw new Error('SESSION_CLEANUP_FAILED');
    if (slot.closing || slot.handle.isBusy() || (slot.run && slot.run.phase !== 'idle'))
      throw new Error('SESSION_BUSY');
    if (options?.requireLocalView !== false && (!slot.view?.installed || !slot.view.valid))
      throw new Error('PRESENTATION_STALE');
    if (options?.remote) this.reserveRemote();
    if (this.operations.size >= LIMITS.operations) {
      this.evictSettledOperations(this.operations.size - LIMITS.operations + 1);
      if (this.operations.size >= LIMITS.operations) throw new Error('OPERATION_LIMIT');
    }
    if (this.kernel.counts().runs >= LIMITS.runs) throw new Error('RUN_LIMIT');
    slot.redact = this.host.settings.captureRedactor(p.workspaceId);
    slot.cancellation = undefined;
    const receipt: RunReceipt = {
      ...slot.scope,
      runId: randomUUID(),
      operationId: p.operationId,
      phase: 'running',
      startedAt: Date.now(),
    };
    const awaitPreFlight = !execute && Boolean(p.regenerate && p.restoreFiles);
    let resolvePreFlight: (() => void) | undefined;
    let rejectPreFlight: ((err: unknown) => void) | undefined;
    let preFlightSettled = !awaitPreFlight;
    const preFlightPromise = awaitPreFlight
      ? new Promise<void>((resolve, reject) => {
          resolvePreFlight = () => {
            if (preFlightSettled) return;
            preFlightSettled = true;
            resolve();
          };
          rejectPreFlight = (err: unknown) => {
            if (preFlightSettled) return;
            preFlightSettled = true;
            reject(err);
          };
        })
      : undefined;

    slot.run = receipt;
    slot.remoteRunId = options?.remote ? receipt.runId : undefined;
    const operationEntry: OperationEntry = {
      remote: Boolean(options?.remote),
      digest,
      receipt,
    };
    this.operations.set(key, operationEntry);
    this.emitRun(slot);
    const imageAttachments: ImageBlock[] | undefined =
      p.attachments && p.attachments.length > 0
        ? p.attachments.map((att) => ({
            type: 'image',
            mediaType: att.mediaType,
            blobSha256: att.blobSha256,
            byteLength: att.byteLength,
            ...(att.width !== undefined ? { width: att.width } : {}),
            ...(att.height !== undefined ? { height: att.height } : {}),
            ...(att.name !== undefined ? { name: att.name } : {}),
            ...(att.sourcePath !== undefined ? { sourcePath: att.sourcePath } : {}),
          }))
        : undefined;
    slot.running = (
      execute
        ? execute(slot.handle)
        : p.references && p.references.length > 0 && !p.regenerate
          ? (async () => {
              const sessionRefs = [];
              const fileRefs = [];
              for (const ref of p.references!) {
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
                      : ref.recordId !== undefined
                        ? [ref.recordId]
                        : undefined;
                  sessionRefs.push({
                    sessionId: ref.sessionId,
                    ...(recordIds ? { recordIds } : {}),
                    ...(ref.branchId !== undefined ? { branchId: ref.branchId } : {}),
                    ...(ref.limit !== undefined ? { limit: ref.limit } : {}),
                    ...(ref.sourceProjectKey ? { sourceProjectKey: ref.sourceProjectKey } : {}),
                    ...(ref.untilRecordId ? { untilRecordId: ref.untilRecordId } : {}),
                  });
                }
              }
              let effectiveInput = p.input;
              if (fileRefs.length > 0) {
                const ws = this.host.workspaces.get(p.workspaceId, true);
                const fileBlocks = v0116HostApi.readFileReferenceBlocks(ws.root, fileRefs, {
                  homeDir: this.host.workspaces.home,
                  redact: slot.redact,
                });
                const fileContext = fileBlocks.map((b) => b.text).join('\n\n');
                if (fileContext) {
                  effectiveInput = `${fileContext}\n\n${p.input}`;
                }
              }
              if (sessionRefs.length > 0) {
                return imageAttachments?.length
                  ? slot.handle.runWithReferences(
                      effectiveInput,
                      sessionRefs,
                      undefined,
                      imageAttachments,
                    )
                  : slot.handle.runWithReferences(effectiveInput, sessionRefs);
              }
              return slot.handle.run(
                effectiveInput,
                undefined,
                withTurnModelBinding(
                  {
                    ...(p.handoff ? { handoff: p.handoff } : {}),
                    ...(imageAttachments?.length ? { attachments: imageAttachments } : {}),
                  },
                  p.turnModelBinding,
                ),
              );
            })()
          : slot.handle.run(
              p.input,
              undefined,
              withTurnModelBinding(
                {
                  regenerate: p.regenerate,
                  restoreFiles: p.restoreFiles,
                  forceRestore: p.force,
                  ...(p.targetMessageId ? { targetMessageId: p.targetMessageId } : {}),
                  ...(awaitPreFlight ? { onBeforeModelStart: resolvePreFlight } : {}),
                  ...(p.handoff ? { handoff: p.handoff } : {}),
                  ...(imageAttachments?.length ? { attachments: imageAttachments } : {}),
                },
                p.turnModelBinding,
              ),
            )
    )
      .then(
        () => {
          resolvePreFlight?.();
          receipt.result = slot.handle.snapshot().operation?.result ?? 'completed';
        },
        (error) => {
          rejectPreFlight?.(error);
          receipt.result = 'failed';
          receipt.error = safeError(error);
        },
      )
      .then(async () => {
        try {
          await slot.cancellation;
        } catch {
          receipt.error = safeError(new Error('SESSION_CLEANUP_FAILED'));
        }
        receipt.phase = slot.handle.isBusy() ? 'settling' : 'idle';
        if (receipt.phase === 'idle') receipt.settledAt = Date.now();
        this.emitRun(slot);
      });

    if (preFlightPromise) {
      const pendingReceipt = preFlightPromise
        .then(() => {
          operationEntry.pending = undefined;
          return { ...receipt };
        })
        .catch(async (err) => {
          await slot.running;
          // 前置还原冲突或目标失效在模型启动前即中止，释放 operationId 便于用户确认覆盖后重试。
          if (this.operations.get(key) === operationEntry) {
            this.operations.delete(key);
          }
          throw err;
        });
      operationEntry.pending = pendingReceipt;
      return await pendingReceipt;
    }

    return { ...receipt };
  }

  /**
   * 监视自动续跑：与前台 `start` 共用同一份 `slot.run` 收据、审批准入与 `run.cancel` 停止能力，
   * 同时允许后台会话标签（`slot.view === undefined`）在不要求前台视图订阅的前提下安全推进。
   * 设计取舍：不登记幂等记录——续跑由监视单飞触发，没有需要去重的客户端操作 ID。
   */
  async autoResume(slot: Slot, input: string, signal: AbortSignal): Promise<void> {
    if (this.kernel.dead || signal.aborted || slot.cleanupFailed || slot.closing) return;
    this.settleIfDone(slot);
    if (slot.handle.isBusy() || (slot.run && slot.run.phase !== 'idle')) return;
    if (this.kernel.counts().runs >= LIMITS.runs) return;
    if (slot.view && (!slot.view.installed || !slot.view.valid)) return;
    slot.redact = this.host.settings.captureRedactor(slot.scope.workspaceId);
    slot.cancellation = undefined;
    const operationId = randomUUID();
    const receipt: RunReceipt = {
      ...slot.scope,
      runId: randomUUID(),
      operationId,
      phase: 'running',
      startedAt: Date.now(),
    };
    slot.run = receipt;
    slot.watchRunId = receipt.runId;
    this.emitRun(slot);
    slot.running = slot.handle
      .run(input, signal)
      .then(
        () => {
          receipt.result = slot.handle.snapshot().operation?.result ?? 'completed';
        },
        (error) => {
          receipt.result = 'failed';
          receipt.error = safeError(error);
        },
      )
      .then(async () => {
        try {
          await slot.cancellation;
        } catch {
          receipt.error = safeError(new Error('SESSION_CLEANUP_FAILED'));
        }
        receipt.phase = slot.handle.isBusy() ? 'settling' : 'idle';
        if (receipt.phase === 'idle') receipt.settledAt = Date.now();
        this.emitRun(slot);
      });
    await slot.running;
  }

  /**
   * 取消一次运行。运行 ID 不匹配返回 OPERATION_UNKNOWN，绝不取消别的运行。
   * 失败边界：取消本身清理失败时把收据置为 settling 并带出错误，留给 settleIfDone 复查。
   */
  cancel(slot: Slot, runId: string): RunReceipt {
    if (!slot.run || slot.run.runId !== runId) throw new Error('OPERATION_UNKNOWN');
    if (slot.run.phase !== 'idle') {
      slot.run.phase = 'cancelling';
      this.emitRun(slot);
      slot.cancellation ??= slot.handle.cancel();
      void slot.cancellation.catch(() => {
        if (slot.run) {
          slot.run.phase = 'settling';
          slot.run.error = safeError(new Error('SESSION_CLEANUP_FAILED'));
          this.emitRun(slot);
        }
      });
    }
    return { ...slot.run };
  }

  /** settling 只是「清理尚未确认」的过渡态；清理完成后没有任何事件会再推进它，
   *  这里在读取与新建运行两个入口复查，避免收据永久卡在 settling 导致会话无法再次运行。 */
  settleIfDone(slot: Slot): void {
    if (slot.run?.phase === 'settling' && !slot.handle.isBusy()) {
      slot.run.phase = 'idle';
      slot.run.settledAt = Date.now();
      this.emitRun(slot);
    }
  }

  /** 按运行来源计数，断开订阅不归还名额；远端仅能淘汰自己的最早终态回执。 */
  private reserveRemote(): void {
    let runs = 0;
    let total = 0;
    let oldest: string | undefined;
    for (const [key, entry] of this.operations) {
      if (!entry.remote) continue;
      total++;
      if (entry.receipt.phase !== 'idle') runs++;
      else if (entry.receipt.settledAt !== undefined) oldest ??= key;
    }
    if (runs >= REMOTE_LIMITS.remoteRuns) throw new Error('RUN_LIMIT');
    if (total >= REMOTE_LIMITS.remoteOperations || this.operations.size >= LIMITS.operations) {
      if (!oldest) throw new Error('OPERATION_LIMIT');
      this.operations.delete(oldest);
    }
  }

  /**
   * 回收已收口的终态回执以腾出新操作额度。
   * 设计取舍：优先按最早结算顺序批量淘汰本地终态回执（单次至少回收四分之一容量上限，既为远程子预算留出余量、
   *   避免本地占满后远程长期饥饿，又保留最近四分之三本地终态以维持本地幂等窗口），保留全部远程终态回执；
   *   仅当本地可回收数量仍不足 `count` 时，才按需逐条淘汰最早结算的远程终态回执，绝不一次清空全部回执。
   */
  evictSettledOperations(count = 1): void {
    if (count <= 0) return;
    const localSettled: Array<{ key: string; settledAt: number }> = [];
    for (const [operationId, entry] of this.operations) {
      if (
        !entry.remote &&
        entry.receipt.phase === 'idle' &&
        entry.receipt.settledAt !== undefined
      ) {
        localSettled.push({ key: operationId, settledAt: entry.receipt.settledAt });
      }
    }
    localSettled.sort((left, right) => left.settledAt - right.settledAt);
    const localBatch = Math.max(count, Math.floor(LIMITS.operations / 4));
    const localToEvict = localSettled.slice(0, localBatch);
    for (const candidate of localToEvict) {
      this.operations.delete(candidate.key);
    }
    const needed = count - localToEvict.length;
    if (needed <= 0) return;
    const remoteSettled: Array<{ key: string; settledAt: number }> = [];
    for (const [operationId, entry] of this.operations) {
      if (entry.remote && entry.receipt.phase === 'idle' && entry.receipt.settledAt !== undefined) {
        remoteSettled.push({ key: operationId, settledAt: entry.receipt.settledAt });
      }
    }
    remoteSettled.sort((left, right) => left.settledAt - right.settledAt);
    for (const candidate of remoteSettled.slice(0, needed)) {
      this.operations.delete(candidate.key);
    }
  }

  /** 运行态变化的统一出口：先推进运行时快照，再刷新检查面，最后发布收据副本。 */
  private emitRun(slot: Slot): void {
    this.kernel.runtimeChanged();
    this.kernel.inspectionChanged(slot);
    if (slot.run && !this.kernel.dead)
      void this.host
        .notify({ type: 'run.changed', receipt: { ...slot.run } }, 'control')
        .catch(() => {});
  }
}
