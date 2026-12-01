import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  type ApprovalChannel,
  type ImageBlock,
  type QuestionHandler,
  type SessionWorktreeBinding,
  isSamePath,
} from '@kiturone/kapibala';
import { type ReferenceSelection, detectProjectRoot } from '@kiturone/kapibala-host/internal';
import {
  DEFAULT_LIMITS,
  type JsonValue,
  type PendingApproval,
  type SessionControl,
  type SnapshotMetadata,
  type WireEvent,
  type WireImageAttachment,
  type WireQuestionAnswer,
  type WireReferenceSelection,
  type WireWorktreeSummary,
} from '@kiturone/kapibala-host/protocol';
import { LocalHostError } from './errors.js';
import {
  type EventCapabilityFilter,
  SessionEventFeed,
  isQuestionWireEvent,
  isRetryWireEvent,
} from './events.js';
import { redactText, sanitizeDisplayText } from './redaction.js';
import { previewToolResult, summarizeToolTarget } from './tool-projection.js';
import type { ResourceFactory, SessionResources } from './types.js';

/** Windows 路径比较不区分大小写；标准化只用于身份判断，资源仍持有真实大小写。 */
function identityPath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** 活动运行在迭代结束和 Core 清理后才能清除；取消信号不等于完成。 */
interface ActiveRun {
  id: string;
  abort: AbortController;
  done: Promise<void>;
}

/** 注册表持有的唯一句柄；业务消费者不得直接修改控制者或活动任务。 */
export interface RegisteredSession {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  /** 物理项目主仓根路径（受管工作树会话指向主仓而非 worktreePath，确保 hooks/permissions 定位一致）。 */
  readonly projectRoot: string;
  readonly streamEpoch: string;
  readonly resources: SessionResources;
  readonly feed: SessionEventFeed;
  controller?: { clientId: string; epoch: string; capabilities?: ReadonlySet<string> };
  active?: ActiveRun;
  closing?: boolean;
  /** 共享在途 dispose；失败后清除，允许同一句柄重试尚未完成的释放步骤。 */
  disposal?: Promise<void>;
  /** Core 仍忙时保留可重试围栏：拒绝新运行，但 close/disconnect/shutdown 必须继续可用。 */
  needsCleanup?: boolean;
  live?: {
    rawEvents: WireEvent[];
    events: JsonValue[];
    baseEvents: JsonValue[];
    bytes: number;
    complete: boolean;
  };
  operations: Map<string, { inputHash: string; runId: string }>;
}

/** 宿主扩展审批与结构化提问路由，不持久化客户端身份或旧批准。 */
export interface RegistryOptions extends ResourceFactory {
  approval?(entry: RegisteredSession): ApprovalChannel;
  question?(entry: RegisteredSession): QuestionHandler;
}

/**
 * 同宿主单会话单控制者/单运行注册表；打开操作串行，避免并行申请越过容量和存储锁。
 * 会话存储锁不等于跨进程工作区锁，不保证独立 CLI 的其他 conversation 写互斥。
 */
export class SessionRegistry {
  readonly serverInstanceId = randomUUID();
  private readonly sessions = new Map<string, RegisteredSession>();
  private opening: Promise<unknown> = Promise.resolve();
  private shuttingDown = false;

  constructor(private readonly options: RegistryOptions) {}

  /** 按资源工厂使用的真实项目根归组；同一工作树子目录重复打开 conversation 复用句柄。 */
  async open(
    workspaceRoot: string,
    conversationId?: string,
    openOptions?: { readonly worktree?: SessionWorktreeBinding },
  ): Promise<{ sessionId: string; conversationId: string; worktree?: WireWorktreeSummary }> {
    if (!path.isAbsolute(workspaceRoot)) throw new Error('WORKSPACE_ROOT_REQUIRED');
    const root = detectProjectRoot(workspaceRoot);
    const identity = identityPath(root);
    const operation = this.opening
      .catch(() => {})
      .then(async () => {
        if (this.shuttingDown) throw new Error('SHUTTING_DOWN');
        if (conversationId !== undefined) {
          const existing = [...this.sessions.values()].find(
            (entry) =>
              !entry.closing &&
              identityPath(entry.workspaceRoot) === identity &&
              entry.resources.conversationId === conversationId,
          );
          if (existing) {
            const existingWt = existing.resources.worktree?.();
            return {
              sessionId: existing.sessionId,
              conversationId: existing.resources.conversationId,
              ...(existingWt ? { worktree: { ...existingWt } } : {}),
            };
          }
        }
        if (this.sessions.size >= DEFAULT_LIMITS.maxOpenSessions) throw new Error('RESOURCE_LIMIT');
        const holder: { entry?: RegisteredSession } = {};
        const approval: ApprovalChannel = {
          requestApproval: (request, signal) =>
            holder.entry && this.options.approval
              ? this.options.approval(holder.entry).requestApproval(request, signal)
              : Promise.resolve('cancel'),
        };
        const questionHandler: QuestionHandler = (request, signal) =>
          holder.entry && this.options.question
            ? this.options.question(holder.entry)(request, signal)
            : Promise.resolve({ status: 'unavailable', answers: {} });
        const resources = await this.options.create(root, conversationId, approval, {
          ...(openOptions?.worktree ? { worktree: openOptions.worktree } : {}),
          questionHandler,
          isHostIdle: () =>
            Boolean(holder.entry) &&
            !this.shuttingDown &&
            !holder.entry!.closing &&
            !holder.entry!.active &&
            !holder.entry!.needsCleanup &&
            [...this.sessions.values()].filter((item) => item.active).length <
              DEFAULT_LIMITS.maxConcurrentRuns,
          onAutoResume: (input, signal) =>
            holder.entry ? this.autoResume(holder.entry, input, signal) : Promise.resolve(),
        });
        const wt = resources.worktree?.();
        const sessionId = randomUUID();
        const streamEpoch = randomUUID();
        const entry: RegisteredSession = {
          sessionId,
          streamEpoch,
          workspaceRoot: root,
          projectRoot: openOptions?.worktree?.projectRoot ?? wt?.projectRoot ?? root,
          resources,
          operations: new Map(),
          feed: new SessionEventFeed(this.serverInstanceId, sessionId, streamEpoch),
        };
        holder.entry = entry;
        this.sessions.set(sessionId, entry);
        return {
          sessionId,
          conversationId: resources.conversationId,
          ...(wt ? { worktree: { ...wt } } : {}),
        };
      });
    this.opening = operation;
    return operation;
  }

  /**
   * 在移除受管 Git Worktree 前关闭绑定在该目录下的空闲本地会话句柄，返回已关闭的 sessionId 列表供宿主清理审批与控制表。
   */
  async closeIdleSessionsInWorktree(worktreePath: string): Promise<string[]> {
    const closedIds: string[] = [];
    const targets = [...this.sessions.values()].filter((entry) => {
      if (entry.closing || entry.active) return false;
      const wt = entry.resources.worktree?.();
      return Boolean(wt && isSamePath(wt.worktreePath, worktreePath));
    });
    for (const entry of targets) {
      entry.closing = true;
      try {
        await this.disposeEntry(entry);
        this.sessions.delete(entry.sessionId);
        closedIds.push(entry.sessionId);
      } catch (error) {
        entry.closing = false;
        throw error;
      }
    }
    return closedIds;
  }

  /** 只接受本宿主会话 ID，不将 conversation ID 当作已授权控制身份。 */
  get(sessionId: string): RegisteredSession {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new Error('SESSION_NOT_FOUND');
    return entry;
  }

  /** attach 与水位读取同步完成；订阅接线由服务端在相同同步段完成。 */
  attach(
    sessionId: string,
    clientId: string,
    mode: 'control' | 'observe',
    pendingApprovals: PendingApproval[] = [],
    options?: EventCapabilityFilter & { capabilities?: ReadonlySet<string> },
  ): SnapshotMetadata {
    const entry = this.get(sessionId);
    if (entry.closing || this.shuttingDown) throw new Error('SHUTTING_DOWN');
    if (mode === 'control') {
      if (entry.controller && entry.controller.clientId !== clientId)
        throw new Error('SESSION_BUSY');
      entry.controller ??= {
        clientId,
        epoch: randomUUID(),
        ...(options?.capabilities ? { capabilities: options.capabilities } : {}),
      };
      if (options?.capabilities) {
        entry.controller.capabilities = options.capabilities;
      }
    }
    return this.snapshot(entry, clientId, pendingApprovals, options);
  }

  /** 控制身份包含实际连接，不把仅知晓 epoch 的观察者当作控制者。 */
  control(sessionId: string, clientId: string, control: SessionControl): RegisteredSession {
    const entry = this.get(sessionId);
    if (!entry.controller || entry.controller.clientId !== clientId)
      throw new Error('CONTROL_REQUIRED');
    if (
      entry.closing ||
      entry.streamEpoch !== control.streamEpoch ||
      entry.controller.epoch !== control.controlEpoch
    )
      throw new Error('STALE_CONTROL');
    return entry;
  }

  /** 只暴露元数据与待审批；历史仍由调用方在申请控制权前捕获，避免重复编码。 */
  snapshot(
    entry: RegisteredSession,
    clientId: string,
    pendingApprovals: PendingApproval[] = [],
    options?: EventCapabilityFilter,
  ): SnapshotMetadata {
    const includeRetry = options?.includeRetry ?? true;
    const includeQuestion = options?.includeQuestion ?? false;
    return {
      sessionId: entry.sessionId,
      streamEpoch: entry.streamEpoch,
      controlEpoch: entry.controller?.clientId === clientId ? entry.controller.epoch : '',
      serverInstanceId: this.serverInstanceId,
      seq: entry.feed.highWaterMarkFor({ includeRetry, includeQuestion }),
      conversationId: entry.resources.conversationId,
      runId: entry.active?.id ?? null,
      pendingApprovals: pendingApprovals.map((approval) => ({ ...approval })),
      openSessions: this.sessions.size,
      maxOpenSessions: DEFAULT_LIMITS.maxOpenSessions,
    };
  }

  /** 在开始任何模型工作前保留幂等结果；不淘汰操作 ID，满后拒绝新的写任务。 */
  start(
    control: SessionControl,
    clientId: string,
    clientOperationId: string,
    input: string,
    references?: readonly WireReferenceSelection[],
    attachments?: readonly WireImageAttachment[],
  ): { runId: string; accepted: true } {
    const entry = this.control(control.sessionId, clientId, control);
    if (this.shuttingDown) throw new Error('SHUTTING_DOWN');
    const hashPayload =
      (references && references.length > 0) || (attachments && attachments.length > 0)
        ? JSON.stringify({ input, references, attachments })
        : input;
    const inputHash = createHash('sha256').update(hashPayload).digest('hex');
    const prior = entry.operations.get(clientOperationId);
    if (prior) {
      if (prior.inputHash !== inputHash) throw new Error('OPERATION_CONFLICT');
      return { runId: prior.runId, accepted: true };
    }
    if (entry.active || entry.needsCleanup) throw new Error('SESSION_BUSY');
    if (
      entry.operations.size >= DEFAULT_LIMITS.maxOperationIds ||
      [...this.sessions.values()].filter((item) => item.active).length >=
        DEFAULT_LIMITS.maxConcurrentRuns
    )
      throw new Error('RESOURCE_LIMIT');
    const runId = randomUUID();
    entry.operations.set(clientOperationId, { inputHash, runId });
    const hostReferences: ReferenceSelection[] | undefined =
      references && references.length > 0
        ? references.map((ref) => ({
            sessionId: ref.sessionId,
            ...(ref.recordId !== undefined ? { recordIds: [ref.recordId] } : {}),
            ...(ref.branchId !== undefined ? { branchId: ref.branchId } : {}),
          }))
        : undefined;
    const hostAttachments: ImageBlock[] | undefined =
      attachments && attachments.length > 0
        ? attachments.map((att) => ({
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
    this.launchRun(
      entry,
      clientOperationId,
      runId,
      input,
      undefined,
      hostReferences,
      hostAttachments,
    );
    return { runId, accepted: true };
  }

  /**
   * 监视自动续跑：不要求已附着控制者（守护进程可在后台唤醒），但完整纳入 `entry.active`
   * 与 `entry.feed` 事件流，使后续附着观察者、`session/cancel` 与审批通道全部按正式运行工作。
   */
  private async autoResume(
    entry: RegisteredSession,
    input: string,
    externalSignal: AbortSignal,
  ): Promise<void> {
    if (
      this.shuttingDown ||
      entry.closing ||
      entry.active ||
      entry.needsCleanup ||
      externalSignal.aborted ||
      [...this.sessions.values()].filter((item) => item.active).length >=
        DEFAULT_LIMITS.maxConcurrentRuns
    )
      return;
    const runId = randomUUID();
    const clientOperationId = `watch-resume:${runId}`;
    const active = this.launchRun(entry, clientOperationId, runId, input, externalSignal);
    await active.done;
  }

  private launchRun(
    entry: RegisteredSession,
    clientOperationId: string,
    runId: string,
    input: string,
    externalSignal?: AbortSignal,
    references?: readonly ReferenceSelection[],
    attachments?: readonly ImageBlock[],
  ): ActiveRun {
    const abort = new AbortController();
    const onExternalAbort = () => abort.abort();
    if (externalSignal) {
      if (externalSignal.aborted) abort.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const active: ActiveRun = { id: runId, abort, done: Promise.resolve() };
    entry.active = active;
    const live = {
      rawEvents: [] as WireEvent[],
      events: [] as JsonValue[],
      baseEvents: [] as JsonValue[],
      bytes: 0,
      complete: true,
    };
    entry.live = live;
    const remember = entry.feed.subscribe((event) => {
      const encoded = JSON.stringify(event);
      const bytes = Buffer.byteLength(encoded);
      if (live.bytes + bytes > DEFAULT_LIMITS.maxSnapshotBytes) {
        live.complete = false;
        abort.abort();
        return;
      }
      if (live.complete) {
        const parsedEvent = JSON.parse(encoded) as WireEvent;
        live.rawEvents.push(parsedEvent);
        if (!isQuestionWireEvent(event)) {
          const retryOnlySeq = entry.feed.highWaterMarkFor({
            includeRetry: true,
            includeQuestion: false,
          });
          live.events.push(
            (retryOnlySeq === event.seq
              ? parsedEvent
              : { ...parsedEvent, seq: retryOnlySeq }) as unknown as JsonValue,
          );
        }
        if (event.type === 'stream_reset') {
          // 流中重置时从非 retry 观察者基线快照中裁掉本轮尾部未提交的文本/思考增量，防晚挂载观察者拼出重复正文。
          while (live.baseEvents.length > 0) {
            const tail = live.baseEvents.at(-1);
            const tailType =
              tail && typeof tail === 'object' && !Array.isArray(tail) ? tail.type : undefined;
            if (tailType !== 'text_delta' && tailType !== 'thinking_delta') break;
            live.baseEvents.pop();
          }
        } else if (!isRetryWireEvent(event) && !isQuestionWireEvent(event)) {
          const baseSeq = entry.feed.highWaterMarkFor({
            includeRetry: false,
            includeQuestion: false,
          });
          live.baseEvents.push(
            (baseSeq === event.seq
              ? parsedEvent
              : { ...parsedEvent, seq: baseSeq }) as unknown as JsonValue,
          );
        }
        live.bytes += bytes;
      }
    });
    active.done = Promise.resolve().then(async () => {
      // 缺失终态事件不能默认为成功；仅在 run_finish 明确报告时采用其状态。
      let outcome: 'completed' | 'failed' | 'cancelled' = 'failed';
      let terminal = false;
      let reportedError = false;
      const allowMidStreamRetry =
        Boolean(entry.controller?.capabilities?.has('retry')) &&
        !entry.feed.hasBaseOnlySubscriber();
      try {
        entry.feed.publish({ type: 'run_started', payload: { clientOperationId }, runId });
        for await (const event of entry.resources.run(input, abort.signal, references, {
          allowMidStreamRetry,
          ...(attachments?.length ? { attachments } : {}),
        })) {
          if (event.type === 'text_delta' || event.type === 'thinking_delta') {
            const text = event.type === 'text_delta' ? event.text : event.thinking;
            for (let offset = 0; offset < text.length; offset += 16_384)
              entry.feed.publish({
                type: event.type,
                payload: { text: text.slice(offset, offset + 16_384) },
                runId,
              });
          } else if (event.type === 'tool_start') {
            entry.feed.publish({
              type: 'tool_start',
              runId,
              payload: {
                toolId: event.id,
                toolName: event.name,
                target: summarizeToolTarget(event.name, event.input, entry.resources.redact),
              },
            });
          } else if (event.type === 'tool_progress') {
            entry.feed.publish({
              type: 'tool_progress',
              runId,
              payload: {
                toolId: event.id,
                toolName: event.name,
                elapsedMs: event.elapsedMs,
                outputBytes: event.outputBytes,
              },
            });
          } else if (event.type === 'tool_finish') {
            const preview = previewToolResult(event.result, entry.resources.redact);
            entry.feed.publish({
              type: 'tool_finish',
              runId,
              payload: {
                toolId: event.id,
                result: preview.result,
                isError: event.isError,
                truncated: preview.truncated,
              },
            });
          } else if (event.type === 'stream_reset') {
            entry.feed.publish({
              type: 'stream_reset',
              runId,
              payload: { step: event.step, attempt: event.attempt },
            });
          } else if (event.type === 'retry_scheduled') {
            const rawMessage = entry.resources.redact
              ? entry.resources.redact(event.message)
              : redactText(event.message, []);
            entry.feed.publish({
              type: 'retry_scheduled',
              runId,
              payload: {
                step: event.step,
                attempt: event.attempt,
                maxRetries: event.maxRetries,
                delayMs: event.delayMs,
                nextRetryAt: event.nextRetryAt,
                category: sanitizeDisplayText(event.category, 64) || 'unknown',
                message: sanitizeDisplayText(rawMessage, 2_000) ?? '正在自动重试',
              },
            });
          } else if (event.type === 'question_requested') {
            const redactStr = (val: string) =>
              entry.resources.redact ? entry.resources.redact(val) : redactText(val, []);
            entry.feed.publish({
              type: 'question_requested',
              runId,
              payload: {
                requestId: event.request.requestId,
                sessionId: entry.sessionId,
                runId,
                ...(event.request.toolCallId ? { toolCallId: event.request.toolCallId } : {}),
                questions: event.request.questions.map((q) => ({
                  id: q.id,
                  ...(q.header
                    ? { header: sanitizeDisplayText(redactStr(q.header), 120) ?? q.id }
                    : {}),
                  question: sanitizeDisplayText(redactStr(q.question), 1_000) ?? q.id,
                  ...(q.multiSelect ? { multiSelect: true } : {}),
                  options: q.options.map((opt) => ({
                    label:
                      sanitizeDisplayText(redactStr(opt.label), 240) ?? opt.label.slice(0, 240),
                    ...(opt.description
                      ? {
                          description:
                            sanitizeDisplayText(redactStr(opt.description), 800) ?? undefined,
                        }
                      : {}),
                  })),
                })),
              },
            });
          } else if (event.type === 'question_resolved') {
            const redactStr = (val: string) =>
              entry.resources.redact ? entry.resources.redact(val) : redactText(val, []);
            const wireAnswers: Record<string, WireQuestionAnswer> = {};
            for (const [qId, ans] of Object.entries(event.resolution.answers ?? {})) {
              wireAnswers[qId] = {
                selectedLabels: (ans.selectedLabels ?? [])
                  .map((item) => sanitizeDisplayText(redactStr(item), 240) ?? '')
                  .filter(Boolean),
                ...(ans.customText
                  ? {
                      customText:
                        sanitizeDisplayText(redactStr(ans.customText), 2_000) ?? undefined,
                    }
                  : {}),
              };
            }
            entry.feed.publish({
              type: 'question_resolved',
              runId,
              payload: {
                requestId: event.requestId,
                resolution: {
                  status: event.resolution.status,
                  answers: wireAnswers,
                },
              },
            });
          } else if (event.type === 'error') {
            reportedError = true;
            // 取消引发的 AbortError 已由终态表达，不再额外制造错误提示。
            if (!abort.signal.aborted) {
              const raw =
                event.modelError?.message ??
                (event.error instanceof Error ? event.error.message : '运行失败');
              const message = entry.resources.redact
                ? entry.resources.redact(raw)
                : redactText(raw, []);
              entry.feed.publish({
                type: 'diagnostic',
                runId,
                payload: {
                  code: event.modelError?.code || 'RUN_ERROR',
                  message: sanitizeDisplayText(message, 2_000) ?? '运行失败',
                },
              });
            }
          } else if (event.type === 'run_finish') {
            terminal = true;
            outcome = event.metrics.status === 'aborted' ? 'cancelled' : event.metrics.status;
          }
        }
      } catch {
        reportedError = true;
      }
      if (!terminal) {
        outcome = abort.signal.aborted && !reportedError ? 'cancelled' : 'failed';
        entry.feed.publish({
          type: 'diagnostic',
          runId,
          payload: { code: 'RUN_INCOMPLETE', message: '运行结束但未收到终态事件' },
        });
      }
      // run() 迭代完全结束后 Core 已有机会执行 finally；无论清理是否成功都必须清除活动围栏。
      let cleanupFailed = false;
      try {
        cleanupFailed = Boolean(entry.resources.isBusy?.());
      } catch {
        cleanupFailed = true;
      }
      entry.active = undefined;
      cleanupFailed ||= Boolean(entry.needsCleanup);
      entry.needsCleanup = cleanupFailed;
      if (cleanupFailed) {
        outcome = 'failed';
        entry.feed.publish({
          type: 'diagnostic',
          runId,
          payload: { code: 'SESSION_CLEANUP_FAILED', message: '会话仍在清理，可重试关闭' },
        });
      }
      entry.feed.publish({ type: 'run_settled', payload: { outcome }, runId });
    });
    active.done = active.done.finally(() => {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      remember();
    });
    // 持有并观察运行 Promise，防止宿主订阅/投影故障形成 unhandledRejection。
    void active.done.catch(() => {});
    return active;
  }

  /**
   * 仅当前 active.id 的取消可重复受理；已结束、未知或属于旧运行的 ID 均拒绝。
   * 控制权和代际先校验，取消失败不能解除清理围栏，也不能误取消后续运行。
   */
  async cancel(control: SessionControl, clientId: string, runId: string): Promise<void> {
    const entry = this.control(control.sessionId, clientId, control);
    if (entry.active?.id !== runId) throw new LocalHostError('RUN_NOT_FOUND');
    entry.active.abort.abort();
    try {
      await entry.resources.cancelChildren?.();
    } catch (error) {
      entry.needsCleanup = true;
      throw new LocalHostError('SESSION_CLEANUP_FAILED', error);
    }
  }

  /** 连接失效后先取消并等待在途清理，再撤销控制身份；清理错误不阻止释放控制权。 */
  async disconnect(clientId: string, sessionId?: string): Promise<void> {
    await Promise.allSettled(
      [...this.sessions.values()]
        .filter(
          (entry) =>
            entry.controller?.clientId === clientId &&
            (!sessionId || entry.sessionId === sessionId),
        )
        .map(async (entry) => {
          entry.active?.abort.abort();
          try {
            await entry.resources.cancelChildren?.();
          } catch {
            entry.needsCleanup = true;
          } finally {
            await entry.active?.done.catch(() => {});
            entry.controller = undefined;
          }
        }),
    );
  }

  /** 只允许 idle 控制者关闭；销毁失败保留句柄供诊断或重试，且不阻塞控制面。 */
  async close(control: SessionControl, clientId: string): Promise<void> {
    const entry = this.control(control.sessionId, clientId, control);
    if (entry.active) throw new Error('SESSION_BUSY');
    entry.closing = true;
    try {
      await this.disposeEntry(entry);
      this.sessions.delete(entry.sessionId);
    } catch (error) {
      entry.closing = false;
      throw error;
    }
  }

  /** 关闭期间拒绝新工作；单会话释放失败不跳过其它会话，全部尝试后统一上报首个错误。 */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await this.opening.catch(() => {});
    const entries = [...this.sessions.values()];
    for (const entry of entries) entry.active?.abort.abort();
    await Promise.allSettled(entries.map((entry) => entry.active?.done));
    const failures: unknown[] = [];
    for (const entry of entries) {
      entry.closing = true;
      try {
        await this.disposeEntry(entry);
        this.sessions.delete(entry.sessionId);
      } catch (error) {
        // 保留在表中并维持 closing，后续 host/shutdown 可重试尚未完成的释放步骤。
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
  }

  /** 每个句柄共享同一在途 dispose；失败后允许重试，成功则永久复用结果。 */
  private disposeEntry(entry: RegisteredSession): Promise<void> {
    entry.disposal ??= entry.resources.dispose().catch((error) => {
      entry.disposal = undefined;
      throw error;
    });
    return entry.disposal;
  }
}
