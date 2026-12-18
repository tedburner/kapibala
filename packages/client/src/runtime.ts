import {
  HostRoutesSnapshot,
  REMOTE_EVENTS,
  REMOTE_METHODS,
} from '@kiturone/kapibala-protocol/remote';
import { type PrewarmedSubscription, runCandidatePrewarm } from './prewarm.js';
import {
  ROUTE_DIAL_TIMEOUT_MS,
  classifyTransportFailure,
  computeBackoffMs,
  higherPriorityTargets,
  orderedRemoteTargets,
} from './router.js';
import { OwnedSubscriptions, type SubscriptionObserver } from './subscriptions.js';
import {
  type ConnectionPhase,
  type DaemonConnection,
  type DaemonTransport,
  NormalizedTransportError,
  type RouteConfig,
  type RouteKind,
  type RouteTarget,
  type TimelineViewState,
  type TrackedOperation,
  type TransportErrorCode,
} from './types.js';

/** `ClientRuntime` 构造选项。 */
export interface ClientRuntimeOptions {
  readonly transport: DaemonTransport;
  /** 已重新授权的业务会话订阅。与时间线订阅分开，禁止把上一条连接的订阅号用于新连接。 */
  readonly restoreOperationSubscription?: (
    conn: DaemonConnection,
    operation: TrackedOperation,
  ) => Promise<string | undefined>;
  readonly routeConfig: RouteConfig;
  /** UUID 生成器；Hermes 无 `crypto.randomUUID` 时由平台适配器注入。 */
  readonly randomId: () => string;
  /** 切回探测间隔（毫秒，默认 120 秒）。 */
  readonly probeIntervalMs?: number;
  /** 路由更新持久化回调（仅当前已验证主机且 revision 严格递增时触发）。 */
  readonly onRoutesUpdated?: (routes: HostRoutesSnapshot) => void;
  /** 撤权或关闭共享回调，供平台清理受限缓存。 */
  readonly onRevoked?: (code: TransportErrorCode) => void;
}

/** 运行时可观测状态快照，供桌面与移动端 UI 订阅。 */
export interface ClientRuntimeState {
  readonly phase: ConnectionPhase;
  readonly activeRoute: RouteKind | null;
  readonly lastError: TransportErrorCode | null;
  readonly routesRevision: number | null;
  readonly pendingOperations: readonly TrackedOperation[];
}

/**
 * 跨端共享客户端运行时：统一管理连接生命周期、多线路自动切换与 Make-before-Break 切回、
 * 断线恢复（`OwnedSubscriptions`）及在途写入操作幂等核对。
 *
 * 前置约束：不直接持有设备私钥或原生网络句柄，全部通过 `DaemonTransport` 注入。
 * 失败边界：安全错误（证书/公钥/Noise/版本不匹配/未知 WSS 握手错误）立即熔断并停止自动重试；
 *   撤权与关闭共享立即清空受限缓存；ACK 丢失的写操作仅通过 `operation.get` 核对，绝不静默重发。
 */
export class ClientRuntime {
  readonly subscriptions = new OwnedSubscriptions();
  private routeConfig: RouteConfig;
  private phase: ConnectionPhase = 'disconnected';
  private activeRoute: RouteKind | null = null;
  private lastError: TransportErrorCode | null = null;
  private connection: DaemonConnection | null = null;
  private connectionGeneration = 0;
  private unsubConnection: Array<() => void> = [];
  private unsubNetwork: (() => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private probeTimer: ReturnType<typeof setInterval> | null = null;
  private backoffAttempt = 0;
  private stopped = true;
  private probing = false;
  private probeBlocked = false;
  private connecting = false;
  private runEpoch = 0;
  private readonly operations = new Map<string, TrackedOperation>();
  private readonly stateListeners = new Set<(state: ClientRuntimeState) => void>();
  private readonly eventListeners = new Set<
    (method: string, subscriptionId: string | null, seq: number | null, params: unknown) => void
  >();

  constructor(private readonly options: ClientRuntimeOptions) {
    this.routeConfig = options.routeConfig;
  }

  /** 读取当前运行时状态快照。 */
  get state(): ClientRuntimeState {
    return {
      phase: this.phase,
      activeRoute: this.activeRoute,
      lastError: this.lastError,
      routesRevision: this.routeConfig.mode === 'remote' ? this.routeConfig.routes.revision : null,
      pendingOperations: [...this.operations.values()],
    };
  }

  /** 订阅运行时连接与操作状态变化。 */
  onStateChange(listener: (state: ClientRuntimeState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  /** 订阅除 Timeline 以外的业务通知（如目录变化、审批通知、待办修订）。 */
  onEvent(
    listener: (
      method: string,
      subscriptionId: string | null,
      seq: number | null,
      params: unknown,
    ) => void,
  ): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  /** 启动连接循环与网络恢复监听；安全熔断后需用户显式调用 `retryAfterAbort()`。 */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.runEpoch += 1;
    this.unsubNetwork =
      this.options.transport.onNetworkResume?.(() => {
        this.onNetworkResumed();
      }) ?? null;
    void this.connectLoop();
  }

  /** 停止运行时并释放当前连接、定时器与网络监听。 */
  stop(): void {
    this.stopped = true;
    this.runEpoch += 1;
    this.clearTimers();
    this.unsubNetwork?.();
    this.unsubNetwork = null;
    this.releaseActiveConnection();
    this.phase = 'disconnected';
    this.activeRoute = null;
    this.emitState();
  }

  /** 用户处理安全告警或重新授权后显式重置熔断状态并重新建连。 */
  retryAfterAbort(): void {
    if (this.stopped) return;
    this.lastError = null;
    this.probeBlocked = false;
    if (this.phase === 'connected') {
      void this.probeHigherPriorityRoute();
      return;
    }
    this.clearReconnectTimer();
    this.backoffAttempt = 0;
    this.phase = 'reconnecting';
    this.emitState();
    void this.connectLoop();
  }

  /** 网络恢复或移动端回前台时重置网络退避；绝不解除安全熔断或撤权状态。 */
  onNetworkResumed(): void {
    if (this.stopped) return;
    if (this.phase === 'security_aborted' || this.phase === 'revoked') return;
    if (this.phase === 'connected') {
      void this.probeHigherPriorityRoute();
      return;
    }
    this.backoffAttempt = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    void this.connectLoop();
  }

  /** 订阅一条会话的增量 Timeline。 */
  subscribeTimeline(
    sessionId: string,
    observer: SubscriptionObserver,
    options?: { readonly workspaceId?: string },
  ): () => void {
    return this.subscriptions.subscribe(sessionId, observer, options);
  }

  /** 读取会话当前 Timeline 快照。 */
  getTimeline(sessionId: string): TimelineViewState | undefined {
    return this.subscriptions.getState(sessionId);
  }

  /** 发起只读 RPC 请求。 */
  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (!this.connection || this.phase !== 'connected') {
      throw new NormalizedTransportError('transport_closed', 'NOT_CONNECTED');
    }
    return await this.connection.request<T>(method, params);
  }

  /**
   * 发起带幂等身份的写操作（如 `message.send`、`external.prompt`、`approval.reply`）。
   *
   * 失败边界：传输断线导致 ACK 丢失时，不静默重发，而是登记为 `uncertain` 并在重连后
   *   自动通过 `operation.get` 核对真实受理结果。
   */
  async submitOperation<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    options?: { readonly sessionId?: string; readonly operationId?: string },
  ): Promise<{ readonly operationId: string; readonly result: T }> {
    if (!this.connection || this.phase !== 'connected') {
      throw new NormalizedTransportError('transport_closed', 'NOT_CONNECTED');
    }
    const operationId = options?.operationId ?? this.options.randomId();
    const record: TrackedOperation = {
      operationId,
      method,
      ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      status: 'inflight',
      createdAt: Date.now(),
    };
    this.operations.set(operationId, record);
    this.emitState();

    const wireParams = { ...params, operationId };

    try {
      const result = await this.connection.request<T>(method, wireParams);
      this.operations.set(operationId, { ...record, status: 'completed' });
      this.emitState();
      return { operationId, result };
    } catch (error) {
      const code = error instanceof NormalizedTransportError ? error.code : undefined;
      if (
        code === 'transport_closed' ||
        code === 'dial_timeout' ||
        code === 'network_unreachable'
      ) {
        this.operations.set(operationId, {
          ...record,
          status: 'uncertain',
          errorCode: code,
        });
      } else {
        this.operations.set(operationId, {
          ...record,
          status: 'failed',
          errorCode: error instanceof Error ? error.message : 'OPERATION_FAILED',
        });
      }
      this.emitState();
      throw error;
    }
  }

  /** 判断当前是否存在在途写操作；有在途写入时禁止触发主动 Make-before-Break 切回。 */
  hasInflightOperations(): boolean {
    for (const op of this.operations.values()) {
      if (op.status === 'inflight') return true;
    }
    return false;
  }

  /**
   * 主动尝试向更高优先级线路进行 Make-before-Break 切回。
   * - 活跃连接有在途写入时直接推迟；
   * - 候选连接失败不影响当前健康活跃连接；
   * - 候选连接完成认证与只读订阅追平后原子切换连接代号并释放旧连接。
   */
  async probeHigherPriorityRoute(): Promise<boolean> {
    if (
      this.stopped ||
      this.probing ||
      this.probeBlocked ||
      this.phase !== 'connected' ||
      !this.activeRoute ||
      this.routeConfig.mode !== 'remote'
    ) {
      return false;
    }
    if (this.hasInflightOperations()) {
      return false;
    }

    const candidates = higherPriorityTargets(this.activeRoute, this.routeConfig.routes);
    if (candidates.length === 0) return false;

    this.probing = true;
    const generation = this.connectionGeneration;
    const config = this.routeConfig;
    try {
      for (const candidate of candidates) {
        if (this.stopped || this.phase !== 'connected' || this.hasInflightOperations()) {
          return false;
        }
        let conn: DaemonConnection | null = null;
        try {
          conn = await this.options.transport.connect(candidate, {
            timeoutMs: ROUTE_DIAL_TIMEOUT_MS[candidate.kind],
          });
        } catch (error) {
          const code = toTransportCode(error);
          const action = classifyTransportFailure(code);
          if (action === 'revoked_abort') {
            this.handleRevoked(code);
            return false;
          }
          // 候选安全失败保留已认证的健康原连接，仅告警并停止继续探测更高优先级候选
          if (action === 'security_abort') {
            this.probeBlocked = true;
            this.lastError = code;
            this.emitState();
            return false;
          }
          continue;
        }

        const isStillSwitchable = () =>
          !this.stopped &&
          this.phase === 'connected' &&
          generation === this.connectionGeneration &&
          config === this.routeConfig &&
          !this.hasInflightOperations();
        if (!isStillSwitchable()) {
          conn.close('SWITCH_DEFERRED');
          return false;
        }
        const prewarmResult = await runCandidatePrewarm(
          conn,
          () => this.subscriptions.sessionIds(),
          (id) => this.subscriptions.getState(id),
          (id) => this.subscriptions.getWorkspaceId(id),
        );
        if (!prewarmResult) {
          conn.close('CANDIDATE_PREWARM_FAILED');
          continue;
        }
        const { prewarmed, changed, stale } = prewarmResult;
        if (changed || stale || !isStillSwitchable()) {
          conn.close('SWITCH_DEFERRED');
          return false;
        }

        const oldConnection = this.connection;
        this.bindActiveConnection(conn, prewarmed);
        oldConnection?.close('ROUTE_UPGRADED');
        return true;
      }
      return false;
    } finally {
      this.probing = false;
    }
  }

  private async connectLoop(): Promise<void> {
    if (this.stopped || this.connecting || this.phase === 'connected') return;
    if (this.phase === 'security_aborted' || this.phase === 'revoked') return;
    const epoch = this.runEpoch;
    this.connecting = true;
    this.clearReconnectTimer();
    this.phase = this.backoffAttempt === 0 ? 'connecting' : 'reconnecting';
    this.emitState();

    try {
      const targets = this.currentTargets();
      for (const target of targets) {
        if (this.stopped || epoch !== this.runEpoch) return;
        try {
          const conn = await this.options.transport.connect(target, {
            timeoutMs: ROUTE_DIAL_TIMEOUT_MS[target.kind],
          });
          if (this.stopped || epoch !== this.runEpoch) {
            conn.close('RUNTIME_STOPPED');
            return;
          }
          this.backoffAttempt = 0;
          this.lastError = null;
          this.bindActiveConnection(conn);
          void this.reconcileUncertainOperations(conn, this.connectionGeneration);
          return;
        } catch (error) {
          if (this.stopped || epoch !== this.runEpoch) return;
          const code = toTransportCode(error);
          this.lastError = code;
          const action = classifyTransportFailure(code);
          if (action === 'revoked_abort') {
            this.handleRevoked(code);
            return;
          }
          if (action === 'security_abort') {
            this.phase = 'security_aborted';
            this.emitState();
            return;
          }
        }
      }
      if (epoch === this.runEpoch) this.scheduleReconnect();
    } finally {
      this.connecting = false;
      // 若在旧拨号阻塞期间执行了 stop() -> start()，确保新一轮生命周期立即接棒建连。
      if (!this.stopped && epoch !== this.runEpoch && this.connection === null) {
        void this.connectLoop();
      }
    }
  }

  private bindActiveConnection(
    conn: DaemonConnection,
    prewarmed?: ReadonlyMap<string, PrewarmedSubscription>,
  ): void {
    this.clearReconnectTimer();
    this.clearConnectionListeners();
    if (this.connection && this.connection !== conn && !prewarmed) {
      this.connection.close('REPLACED');
    }
    this.connection = conn;
    const gen = prewarmed
      ? this.subscriptions.swapConnection(conn, prewarmed)
      : this.subscriptions.attachConnection(conn);
    this.connectionGeneration = gen;
    this.activeRoute = conn.route.kind;
    this.phase = 'connected';
    this.emitState();

    this.unsubConnection.push(
      conn.onEvent((method, subscriptionId, seq, params) => {
        if (gen !== this.connectionGeneration) return;
        if (method === REMOTE_EVENTS.routesUpdated) {
          this.handleRoutesUpdated(params);
          return;
        }
        this.subscriptions.handleEvent(gen, method, subscriptionId, params);
        for (const listener of [...this.eventListeners]) {
          listener(method, subscriptionId, seq, params);
        }
      }),
    );

    this.unsubConnection.push(
      conn.onClose((code) => {
        if (gen !== this.connectionGeneration) return;
        this.clearConnectionListeners();
        this.connection = null;
        this.activeRoute = null;
        this.subscriptions.detachConnection(gen);
        this.lastError = code;
        const action = classifyTransportFailure(code);
        if (action === 'revoked_abort') {
          this.handleRevoked(code);
          return;
        }
        if (action === 'security_abort') {
          this.phase = 'security_aborted';
          this.emitState();
          return;
        }
        this.scheduleReconnect();
      }),
    );

    this.startProbeTimer();
  }

  private handleRoutesUpdated(params: unknown): void {
    if (this.routeConfig.mode !== 'remote') return;
    const parsed = HostRoutesSnapshot.safeParse(params);
    if (!parsed.success) return;
    if (parsed.data.revision <= this.routeConfig.routes.revision) return;
    this.routeConfig = { mode: 'remote', routes: parsed.data };
    this.options.onRoutesUpdated?.(parsed.data);
    this.emitState();
    void this.probeHigherPriorityRoute();
  }

  private async reconcileUncertainOperations(conn: DaemonConnection, gen: number): Promise<void> {
    for (const [operationId, op] of [...this.operations.entries()]) {
      if (op.status !== 'uncertain') continue;
      if (gen !== this.connectionGeneration) return;
      try {
        const subscriptionId = await this.options.restoreOperationSubscription?.(conn, op);
        if (gen !== this.connectionGeneration) return;
        if (!subscriptionId) continue;
        const res = (await conn.request(REMOTE_METHODS.operationGet, {
          subscriptionId,
          operationId,
        })) as {
          readonly status?: string;
        };
        if (gen !== this.connectionGeneration) return;
        if (res?.status === 'completed' || res?.status === 'accepted') {
          this.operations.set(operationId, {
            ...op,
            status: res.status === 'completed' ? 'completed' : 'accepted',
          });
          this.emitState();
        }
      } catch {
        // 未知或已淘汰继续维持 `uncertain`（结果待确认），严禁静默重发。
      }
    }
  }

  private handleRevoked(code: TransportErrorCode): void {
    this.clearTimers();
    this.releaseActiveConnection();
    this.subscriptions.clearOnRevoke();
    this.phase = 'revoked';
    this.activeRoute = null;
    this.lastError = code;
    this.options.onRevoked?.(code);
    this.emitState();
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.clearReconnectTimer();
    this.stopProbeTimer();
    this.phase = 'reconnecting';
    this.emitState();
    const delay = computeBackoffMs(this.routeConfig.mode, this.backoffAttempt);
    this.backoffAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectLoop();
    }, delay);
  }

  private currentTargets(): RouteTarget[] {
    if (this.routeConfig.mode === 'local') {
      return [{ kind: 'local', url: this.routeConfig.localUrl }];
    }
    return orderedRemoteTargets(this.routeConfig.routes);
  }

  private startProbeTimer(): void {
    this.stopProbeTimer();
    if (this.routeConfig.mode !== 'remote') return;
    const interval = this.options.probeIntervalMs ?? 120_000;
    if (interval <= 0) return;
    this.probeTimer = setInterval(() => {
      void this.probeHigherPriorityRoute();
    }, interval);
  }

  private stopProbeTimer(): void {
    if (this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearReconnectTimer();
    this.stopProbeTimer();
  }

  private clearConnectionListeners(): void {
    for (const unsub of this.unsubConnection) unsub();
    this.unsubConnection = [];
  }

  private releaseActiveConnection(): void {
    this.clearConnectionListeners();
    const prevGen = this.connectionGeneration;
    this.connectionGeneration += 1;
    const conn = this.connection;
    this.connection = null;
    this.subscriptions.detachConnection(prevGen);
    conn?.close('CLIENT_CLOSED');
  }

  private emitState(): void {
    const snap = this.state;
    for (const listener of [...this.stateListeners]) {
      listener(snap);
    }
  }
}

function toTransportCode(error: unknown): TransportErrorCode {
  if (error instanceof NormalizedTransportError) return error.code;
  return 'wss_handshake_unknown';
}
