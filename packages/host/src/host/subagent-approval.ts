import {
  type ApprovalChannel,
  type ApprovalChoice,
  type ApprovalRequest,
  type EventLogger,
  SessionApprovalCache,
  type SubagentApprovalOrigin,
  computeApprovalBatchKey,
  mergeApprovalBatchRequests,
} from '@kiturone/kapibala';

/**
 * 同一父会话任务树共享的人工审批指纹缓存。
 *
 * 前置约束与设计取舍：
 * - 指纹复用 Core `SessionApprovalCache.key`，覆盖 `toolName`、`capabilities`、`input`、`rootDir`、
 *   `shell` 与 `executionIdentity`，刻意不把 `subagentOrigin` 纳入哈希，使同一任务树下的兄弟子代理
 *   对完全相同的执行目标复用单次会话级裁决；
 * - 显式携带自定义收紧版 `allowedTools` 的子代理仅允许读取本缓存、禁止回写，防止缩权子代理污染父级缓存。
 */
export class TreeApprovalCache {
  private readonly keyBuilder = new SessionApprovalCache();
  private readonly choices = new Map<string, 'allow' | 'deny'>();

  /** 计算与子代理身份无关的确定性执行目标指纹。 */
  fingerprint(request: ApprovalRequest): string {
    return this.keyBuilder.key(request);
  }

  /** 查询同一会话树内已记录的会话级允许或拒绝结论。 */
  get(request: ApprovalRequest): 'allow' | 'deny' | undefined {
    return this.choices.get(this.fingerprint(request));
  }

  /** 按指纹查询会话树缓存。 */
  getByFingerprint(fingerprint: string): 'allow' | 'deny' | undefined {
    return this.choices.get(fingerprint);
  }

  /** 写入会话级允许或拒绝结论（允许结论要求请求自身允许会话缓存）。 */
  set(request: ApprovalRequest, choice: 'allow' | 'deny'): void {
    if (choice === 'allow' && !request.sessionAllowed) return;
    this.choices.set(this.fingerprint(request), choice);
  }

  /** 清空会话树缓存（父会话销毁时调用）。 */
  clear(): void {
    this.choices.clear();
  }
}

interface InFlightApprovalEntry {
  readonly id: number;
  readonly fingerprint: string;
  readonly sessionAllowed: boolean;
  readonly settleFromSibling: (choice: ApprovalChoice) => void;
}

/** `P2.1` 单次批次合并审批的最大子项数上限（与 Wire 协议 `batchItems` maxItems=32 严格对齐）。 */
export const MAX_APPROVAL_BATCH_SIZE = 32;

/** `SessionApprovalHub` 可选构造项：注入审计日志器与会话 ID（支持惰性 getter），用于记录 `P2.1` 批次审批决断。 */
export interface SessionApprovalHubOptions {
  readonly eventLogger?: EventLogger;
  readonly sessionId?: string | (() => string);
}

interface PendingBatchBucket {
  readonly batchKey: string;
  readonly items: Array<{
    readonly request: ApprovalRequest;
    readonly canWriteTreeCache: boolean;
    readonly signal?: AbortSignal;
    readonly onBeforePrompt?: () => () => void;
    readonly resolve: (choice: ApprovalChoice) => void;
  }>;
  scheduled: boolean;
}

/**
 * 绑定父会话生命周期的常驻审批中枢（`SessionApprovalHub`）。
 *
 * 职责与失败边界：
 * - 与单次父轮次运行解耦：即使父会话当前处于 `idle`，后台 `detached` 子代理冒泡的审批仍可经此中枢送达宿主；
 * - 持有同一父会话树的 `TreeApprovalCache` 与在途等待队列；当任一未缩权调用获得 `allow_session` / `deny_session` 时，
 *   立即唤醒同队列中等待相同指纹的兄弟请求并中止其冗余上游弹窗；
 * - 对同一微任务窗口内并发到达、且具有相同 `(action, riskClass, suggestedRule.resource)` 合并键的待批请求，
 *   执行 `P2.1` 同批同类折叠（仅 1 次上游审批交互、同步裁决整组并写入 `host.permission` 审计日志）；
 * - 父会话 `dispose()` 时调用 `dispose()`，立即中止并收口树内全部挂起审批。
 */
export class SessionApprovalHub {
  readonly cache = new TreeApprovalCache();
  private readonly inFlight = new Map<number, InFlightApprovalEntry>();
  private readonly pendingBatches = new Map<string, PendingBatchBucket>();
  private readonly activeBatchControllers = new Set<AbortController>();
  private nextId = 1;
  private disposed = false;

  constructor(
    private readonly upstream: ApprovalChannel,
    private readonly options: SessionApprovalHubOptions = {},
  ) {}

  /** 为根父会话自身生成绑定同树缓存与队列重判的审批通道。 */
  createRootChannel(): ApprovalChannel {
    return {
      requestApproval: (request, signal) =>
        this.requestThroughHub(request, { canWriteTreeCache: true, signal }),
    };
  }

  /**
   * 经中枢发起一次人工审批：命中同树缓存时直接放行/拒绝，可合并的并发同类请求在微任务窗口自动折叠为批次卡，
   * 未命中时登记在途队列并在会话级裁决到达时联动消解兄弟请求。
   */
  async requestThroughHub(
    request: ApprovalRequest,
    options: {
      readonly canWriteTreeCache: boolean;
      readonly signal?: AbortSignal;
      readonly onBeforePrompt?: () => () => void;
    },
  ): Promise<ApprovalChoice> {
    if (this.disposed || options.signal?.aborted) return 'cancel';

    const fingerprint = this.cache.fingerprint(request);
    const cached = this.cache.getByFingerprint(fingerprint);
    if (cached === 'allow' && request.sessionAllowed) return 'allow_once';
    if (cached === 'deny') return 'deny_once';

    const batchKey = !request.batchItems ? computeApprovalBatchKey(request) : undefined;
    if (batchKey) {
      return this.enqueueBatchable(batchKey, request, options);
    }
    return this.dispatchSingleUpstream(request, options);
  }

  private enqueueBatchable(
    batchKey: string,
    request: ApprovalRequest,
    options: {
      readonly canWriteTreeCache: boolean;
      readonly signal?: AbortSignal;
      readonly onBeforePrompt?: () => () => void;
    },
  ): Promise<ApprovalChoice> {
    return new Promise<ApprovalChoice>((resolve) => {
      let bucket = this.pendingBatches.get(batchKey);
      if (!bucket) {
        bucket = { batchKey, items: [], scheduled: false };
        this.pendingBatches.set(batchKey, bucket);
      }
      bucket.items.push({
        request,
        canWriteTreeCache: options.canWriteTreeCache,
        signal: options.signal,
        onBeforePrompt: options.onBeforePrompt,
        resolve,
      });
      if (!bucket.scheduled) {
        bucket.scheduled = true;
        queueMicrotask(() => {
          void this.flushBatchBucket(batchKey);
        });
      }
    });
  }

  private resolveSessionId(): string {
    const raw =
      typeof this.options.sessionId === 'function'
        ? this.options.sessionId()
        : this.options.sessionId;
    return raw || 'host';
  }

  private async flushBatchBucket(batchKey: string): Promise<void> {
    const bucket = this.pendingBatches.get(batchKey);
    if (!bucket) return;
    this.pendingBatches.delete(batchKey);

    const activeItems = bucket.items.filter((item) => {
      if (this.disposed || item.signal?.aborted) {
        item.resolve('cancel');
        return false;
      }
      return true;
    });
    if (activeItems.length === 0) return;

    // 严格限制单批合并容量 <= MAX_APPROVAL_BATCH_SIZE（32），超量时分批依次审批。
    for (let offset = 0; offset < activeItems.length; offset += MAX_APPROVAL_BATCH_SIZE) {
      const chunk = activeItems.slice(offset, offset + MAX_APPROVAL_BATCH_SIZE);
      await this.flushBatchChunk(chunk);
    }
  }

  private async flushBatchChunk(items: PendingBatchBucket['items']): Promise<void> {
    const activeItems: PendingBatchBucket['items'] = [];
    for (const item of items) {
      if (this.disposed || item.signal?.aborted) {
        item.resolve('cancel');
        continue;
      }
      const fp = this.cache.fingerprint(item.request);
      const cached = this.cache.getByFingerprint(fp);
      if (cached === 'allow' && item.request.sessionAllowed) {
        item.resolve('allow_once');
        continue;
      }
      if (cached === 'deny') {
        item.resolve('deny_once');
        continue;
      }
      activeItems.push(item);
    }
    if (activeItems.length === 0) return;

    if (activeItems.length === 1) {
      const only = activeItems[0]!;
      const choice = await this.dispatchSingleUpstream(only.request, {
        canWriteTreeCache: only.canWriteTreeCache,
        signal: only.signal,
        onBeforePrompt: only.onBeforePrompt,
      });
      only.resolve(choice);
      return;
    }

    const mergedRequest = mergeApprovalBatchRequests(activeItems.map((item) => item.request));
    const batchController = new AbortController();
    this.activeBatchControllers.add(batchController);
    let resolveOnBatchAbort!: (choice: ApprovalChoice) => void;
    const batchAbortPromise = new Promise<ApprovalChoice>((resolve) => {
      resolveOnBatchAbort = resolve;
    });
    const onBatchAbort = () => resolveOnBatchAbort('cancel');
    batchController.signal.addEventListener('abort', onBatchAbort, { once: true });

    const settledItems = new Set<PendingBatchBucket['items'][number]>();
    const resumeByItem = new Map<PendingBatchBucket['items'][number], (() => void) | undefined>();
    for (const item of activeItems) {
      resumeByItem.set(item, item.onBeforePrompt?.());
    }

    const abortListeners: Array<{ signal: AbortSignal; fn: () => void }> = [];
    for (const item of activeItems) {
      if (!item.signal) continue;
      const onItemAbort = () => {
        if (!settledItems.has(item)) {
          settledItems.add(item);
          const resume = resumeByItem.get(item);
          resumeByItem.delete(item);
          resume?.();
          item.resolve('cancel');
        }
        if (activeItems.every((entry) => settledItems.has(entry) || entry.signal?.aborted)) {
          batchController.abort();
        }
      };
      if (item.signal.aborted) {
        onItemAbort();
      } else {
        item.signal.addEventListener('abort', onItemAbort, { once: true });
        abortListeners.push({ signal: item.signal, fn: onItemAbort });
      }
    }

    let choice: ApprovalChoice = 'deny_once';
    try {
      if (batchController.signal.aborted) {
        choice = 'cancel';
      } else {
        const upstreamPromise = this.upstream.requestApproval(
          mergedRequest,
          batchController.signal,
        );
        // 批次被 dispose 或全员中止时吞掉迟到的上游拒绝，避免未处理 Promise 拒绝。
        upstreamPromise.catch(() => {});
        choice = await Promise.race([upstreamPromise, batchAbortPromise]);
      }
    } catch {
      choice = 'cancel';
    } finally {
      this.activeBatchControllers.delete(batchController);
      batchController.signal.removeEventListener('abort', onBatchAbort);
      for (const { signal, fn } of abortListeners) {
        signal.removeEventListener('abort', fn);
      }
      for (const resume of resumeByItem.values()) {
        resume?.();
      }
      resumeByItem.clear();
    }

    if (activeItems.every((item) => item.canWriteTreeCache)) {
      const cacheAllow =
        (choice === 'allow_session' && mergedRequest.sessionAllowed) ||
        (choice === 'allow_project' && Boolean(mergedRequest.projectRuleAllowed)) ||
        choice === 'allow_global';
      if (cacheAllow) {
        for (const item of activeItems) {
          this.cache.set(item.request, 'allow');
          this.resolveMatchingSiblings(
            -1,
            this.cache.fingerprint(item.request),
            'allow_once',
            true,
          );
        }
      } else if (choice === 'deny_session') {
        for (const item of activeItems) {
          this.cache.set(item.request, 'deny');
          this.resolveMatchingSiblings(
            -1,
            this.cache.fingerprint(item.request),
            'deny_once',
            false,
          );
        }
      }
    }

    await this.options.eventLogger
      ?.recordAudit({
        level: 'info',
        domain: 'host.permission',
        event: 'permission.batch_decided',
        sessionId: this.resolveSessionId(),
        fields: {
          toolName: mergedRequest.toolName,
          approvalChoice: choice,
          decision:
            choice === 'allow_once' ||
            choice === 'allow_session' ||
            choice === 'allow_project' ||
            choice === 'allow_global'
              ? 'allow'
              : 'deny',
          count: activeItems.length,
          ...(mergedRequest.riskClass ? { maxClass: mergedRequest.riskClass } : {}),
        },
      })
      .catch(() => {});

    for (const item of activeItems) {
      if (settledItems.has(item)) continue;
      settledItems.add(item);
      item.resolve(item.signal?.aborted || this.disposed ? 'cancel' : choice);
    }
  }

  private async dispatchSingleUpstream(
    request: ApprovalRequest,
    options: {
      readonly canWriteTreeCache: boolean;
      readonly signal?: AbortSignal;
      readonly onBeforePrompt?: () => () => void;
    },
  ): Promise<ApprovalChoice> {
    if (this.disposed || options.signal?.aborted) return 'cancel';

    const fingerprint = this.cache.fingerprint(request);
    const cached = this.cache.getByFingerprint(fingerprint);
    if (cached === 'allow' && request.sessionAllowed) return 'allow_once';
    if (cached === 'deny') return 'deny_once';

    const entryId = this.nextId++;
    const upstreamController = new AbortController();
    const onCallerAbort = () => upstreamController.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) return 'cancel';
      options.signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const resumeHook = options.onBeforePrompt?.();
    let settledBySibling: ApprovalChoice | undefined;
    let resolveSibling!: (choice: ApprovalChoice) => void;
    const siblingPromise = new Promise<ApprovalChoice>((resolve) => {
      resolveSibling = resolve;
    });

    this.inFlight.set(entryId, {
      id: entryId,
      fingerprint,
      sessionAllowed: request.sessionAllowed,
      settleFromSibling: (choice) => {
        if (settledBySibling !== undefined) return;
        settledBySibling = choice;
        upstreamController.abort();
        resolveSibling(choice);
      },
    });

    try {
      const upstreamPromise = this.upstream.requestApproval(request, upstreamController.signal);
      // 同级分支抢先结算并中止上游审批时，吞掉上游 Promise 可能产生的迟到拒绝，避免进程级 unhandledRejection。
      upstreamPromise.catch(() => {});
      const choice = await Promise.race([upstreamPromise, siblingPromise]);
      const finalChoice = settledBySibling ?? choice;
      if (settledBySibling === undefined && options.canWriteTreeCache) {
        if (
          (finalChoice === 'allow_session' && request.sessionAllowed) ||
          (finalChoice === 'allow_project' && Boolean(request.projectRuleAllowed)) ||
          finalChoice === 'allow_global'
        ) {
          this.cache.set(request, 'allow');
          this.resolveMatchingSiblings(entryId, fingerprint, 'allow_once', true);
        } else if (finalChoice === 'deny_session') {
          this.cache.set(request, 'deny');
          this.resolveMatchingSiblings(entryId, fingerprint, 'deny_once', false);
        }
      }
      return finalChoice;
    } finally {
      this.inFlight.delete(entryId);
      options.signal?.removeEventListener('abort', onCallerAbort);
      upstreamController.abort();
      resumeHook?.();
    }
  }

  /** 撤销当前会话树内所有挂起审批（含已冲刷在途的 `P2.1` 批次审批）并清空缓存。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const bucket of [...this.pendingBatches.values()]) {
      for (const item of bucket.items) {
        item.resolve('cancel');
      }
    }
    this.pendingBatches.clear();
    for (const controller of [...this.activeBatchControllers]) {
      controller.abort();
    }
    this.activeBatchControllers.clear();
    for (const entry of [...this.inFlight.values()]) {
      entry.settleFromSibling('cancel');
    }
    this.inFlight.clear();
    this.cache.clear();
  }

  private resolveMatchingSiblings(
    sourceId: number,
    fingerprint: string,
    choice: ApprovalChoice,
    requireSessionAllowed: boolean,
  ): void {
    for (const entry of [...this.inFlight.values()]) {
      if (entry.id === sourceId || entry.fingerprint !== fingerprint) continue;
      if (requireSessionAllowed && !entry.sessionAllowed) continue;
      entry.settleFromSibling(choice);
    }
  }
}

/**
 * 子代理冒泡审批包装器配置选项。
 */
export interface SubagentApprovalChannelOptions {
  /** 父宿主或父会话审批通道；缺省时回退为非交互拒绝。 */
  readonly parentChannel?: ApprovalChannel;
  /** 可选会话树常驻审批中枢；提供时启用跨子代理 `allow_session` 缓存共享与排队重判。 */
  readonly hub?: SessionApprovalHub;
  /** 当前子代理自身的身份快照；仅在请求尚未携带更内层 `subagentOrigin` 时写入。 */
  readonly origin: SubagentApprovalOrigin;
  /** 是否允许将 `allow_session` / `deny_session` 写回父树共享缓存（传了自定义 `allowedTools` 时置 false）。 */
  readonly canWriteTreeCache?: boolean;
  /** 人工审批挂起期间暂停子代理运行超时钟的钩子；返回幂等恢复函数。 */
  readonly pauseTimeout?: () => () => void;
}

/**
 * 创建子代理向父会话冒泡的组合式 `ApprovalChannel` 包装器。
 *
 * 保证：
 * 1. 多层嵌套（`root -> A -> B`）采用 `request.subagentOrigin ?? options.origin` 保留最内层实际调用方身份；
 * 2. 先查询 `SessionApprovalHub` 同树缓存，已获 `allow_session` 授权时免弹窗直接返回 `'allow_once'`；
 * 3. 进入真实人工等待前调用 `pauseTimeout()` 冻结子代理 5 分钟墙钟预算，`finally` 内无条件恢复；
 * 4. 未缩权子代理获得 `'allow_session'` 时写入同树缓存并自动放行队列中同指纹的兄弟请求。
 */
export function createSubagentApprovalChannel(
  options: SubagentApprovalChannelOptions,
): ApprovalChannel | undefined {
  if (!options.hub && !options.parentChannel) return undefined;
  const canWriteTreeCache = options.canWriteTreeCache ?? true;

  return {
    async requestApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalChoice> {
      const enrichedRequest: ApprovalRequest = {
        ...request,
        subagentOrigin: request.subagentOrigin ?? options.origin,
      };
      if (options.hub) {
        return options.hub.requestThroughHub(enrichedRequest, {
          canWriteTreeCache,
          signal,
          onBeforePrompt: options.pauseTimeout,
        });
      }
      const resumeTimeout = options.pauseTimeout?.();
      try {
        return await options.parentChannel!.requestApproval(enrichedRequest, signal);
      } finally {
        resumeTimeout?.();
      }
    },
  };
}
