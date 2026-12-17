import { utf8 } from '@kiturone/kapibala-protocol';
import {
  REMOTE_EVENTS,
  REMOTE_METHODS,
  TimelineDeltaEvent,
  TimelineFetchResult,
  TimelineInvalidatedEvent,
  type TimelineItem,
  TimelineResumeResult,
  TimelineResyncRequiredEvent,
  TimelineSubscribeResult,
} from '@kiturone/kapibala-protocol/remote';
import type { PrewarmedSubscription } from './prewarm.js';
import type { DaemonConnection, TimelineViewState } from './types.js';

/** 引导期单订阅实时帧缓存上限：最多 128 帧或 1 MiB，任一超限即溢出重拉。 */
export const MAX_BUFFERED_DELTA_FRAMES = 128;
export const MAX_BUFFERED_DELTA_BYTES = 1024 * 1024;

/** 订阅观察者回调：既接收视图变化，也接收恢复完成事件。 */
export interface SubscriptionObserver {
  onStateChange(state: TimelineViewState): void;
  onRestored?(sessionId: string, state: TimelineViewState): void;
}

interface BufferedFrame {
  readonly event: TimelineDeltaEvent;
  readonly bytes: number;
}

interface OwnedEntry {
  readonly sessionId: string;
  readonly workspaceId?: string;
  readonly observers: Set<SubscriptionObserver>;
  remoteSubscriptionId: string | null;
  epoch: number | null;
  projectionId: string | null;
  lastSeq: number;
  items: TimelineItem[];
  readonly appliedKeys: Set<string>;
  readonly terminalToolCalls: Set<string>;
  status: TimelineViewState['status'];
  /** 引导期或追页期暂存的实时增量帧。 */
  buffer: BufferedFrame[];
  bufferedBytes: number;
  bufferOverflowed: boolean;
  /** 单订阅串行恢复令牌，丢弃过期的并发或旧代恢复结果。 */
  syncToken: number;
  syncingPromise: Promise<void> | null;
}

function itemKey(item: TimelineItem): string {
  return `${item.epoch}:${item.seq}:${item.itemIndex}`;
}

/**
 * 跨重连持有的会话订阅管理器。
 *
 * 前置约束：UI 始终持有稳定的本地订阅句柄，断线后保留观察者、已应用视图与游标，
 *   重连或切线时只更换底层连接代号与远端 `subscriptionId`。
 * 失败边界：任何旧连接代号、旧同步令牌的响应一律丢弃；引导期缓存超限（128 帧或 1 MiB）
 *   强制从已应用水位重新拉取，绝不把被丢弃的帧视作已确认。
 */
export class OwnedSubscriptions {
  private readonly entries = new Map<string, OwnedEntry>();
  private readonly byRemoteId = new Map<string, OwnedEntry>();
  private connection: DaemonConnection | null = null;
  private connectionGeneration = 0;

  /** 读取当前连接代号（主要用于测试与诊断）。 */
  get generation(): number {
    return this.connectionGeneration;
  }

  /**
   * 登记本地会话订阅；若已有活跃连接则立即执行「先订阅、再取页、后消费缓存」恢复流程。
   * 返回稳定的取消订阅函数。
   */
  subscribe(
    sessionId: string,
    observer: SubscriptionObserver,
    options?: { readonly workspaceId?: string },
  ): () => void {
    let entry = this.entries.get(sessionId);
    if (!entry) {
      entry = {
        sessionId,
        workspaceId: options?.workspaceId,
        observers: new Set(),
        remoteSubscriptionId: null,
        epoch: null,
        projectionId: null,
        lastSeq: 0,
        items: [],
        appliedKeys: new Set(),
        terminalToolCalls: new Set(),
        status: 'idle',
        buffer: [],
        bufferedBytes: 0,
        bufferOverflowed: false,
        syncToken: 0,
        syncingPromise: null,
      };
      this.entries.set(sessionId, entry);
    }
    entry.observers.add(observer);
    observer.onStateChange(this.snapshotOf(entry));

    if (this.connection && !entry.remoteSubscriptionId && !entry.syncingPromise) {
      void this.startRestore(entry, this.connectionGeneration, this.connection);
    }

    return () => {
      const target = this.entries.get(sessionId);
      if (!target) return;
      target.observers.delete(observer);
      if (target.observers.size === 0) {
        const remoteId = target.remoteSubscriptionId;
        if (remoteId) {
          this.byRemoteId.delete(remoteId);
          void this.connection
            ?.request(REMOTE_METHODS.timelineUnsubscribe, { subscriptionId: remoteId })
            .catch(() => {});
        }
        this.entries.delete(sessionId);
      }
    };
  }

  /** 读取指定会话当前的视图快照。 */
  getState(sessionId: string): TimelineViewState | undefined {
    const entry = this.entries.get(sessionId);
    return entry ? this.snapshotOf(entry) : undefined;
  }

  /** 列出全部已登记会话标识。 */
  sessionIds(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * 绑定一条新的已认证连接，递增 `connectionGeneration` 并为全部已登记会话串行重建远端订阅。
   */
  attachConnection(connection: DaemonConnection): number {
    this.connectionGeneration += 1;
    const gen = this.connectionGeneration;
    this.connection = connection;
    this.byRemoteId.clear();

    for (const entry of this.entries.values()) {
      entry.remoteSubscriptionId = null;
      this.resetTransientBuffer(entry);
      void this.startRestore(entry, gen, connection);
    }
    return gen;
  }

  /**
   * 底层断线：释放远端订阅与半成品缓冲，保留本地观察者、已应用视图与游标。
   */
  detachConnection(gen: number): void {
    if (gen !== this.connectionGeneration) return;
    this.connection = null;
    this.byRemoteId.clear();
    for (const entry of this.entries.values()) {
      entry.remoteSubscriptionId = null;
      entry.syncToken += 1;
      entry.syncingPromise = null;
      this.resetTransientBuffer(entry);
      if (entry.status !== 'revoked') {
        entry.status = 'idle';
        this.notify(entry);
      }
    }
  }

  /**
   * 撤权清理：立即清空所有受限视图与游标并标记 `revoked`。
   */
  clearOnRevoke(): void {
    this.connectionGeneration += 1;
    this.connection = null;
    this.byRemoteId.clear();
    for (const entry of this.entries.values()) {
      entry.remoteSubscriptionId = null;
      entry.epoch = null;
      entry.projectionId = null;
      entry.lastSeq = 0;
      entry.items = [];
      entry.appliedKeys.clear();
      entry.terminalToolCalls.clear();
      entry.syncToken += 1;
      entry.syncingPromise = null;
      this.resetTransientBuffer(entry);
      entry.status = 'revoked';
      this.notify(entry);
    }
  }

  /**
   * 接收来自当前连接的 Timeline 事件；旧连接或未知订阅标识的事件直接忽略。
   */
  handleEvent(gen: number, method: string, subscriptionId: string | null, params: unknown): void {
    if (gen !== this.connectionGeneration || !subscriptionId) return;
    const entry = this.byRemoteId.get(subscriptionId);
    if (!entry || entry.remoteSubscriptionId !== subscriptionId) return;

    if (method === REMOTE_EVENTS.timelineDelta) {
      const parsed = TimelineDeltaEvent.safeParse(params);
      if (!parsed.success || parsed.data.sessionId !== entry.sessionId) return;
      this.handleDelta(entry, gen, parsed.data);
      return;
    }

    if (method === REMOTE_EVENTS.timelineResyncRequired) {
      const parsed = TimelineResyncRequiredEvent.safeParse(params);
      if (!parsed.success || parsed.data.sessionId !== entry.sessionId) return;
      if (this.connection && !entry.syncingPromise) {
        void this.runResync(entry, gen, this.connection, parsed.data.latestSeq);
      }
      return;
    }

    if (method === REMOTE_EVENTS.timelineInvalidated) {
      const parsed = TimelineInvalidatedEvent.safeParse(params);
      if (!parsed.success || parsed.data.sessionId !== entry.sessionId) return;
      if (parsed.data.reason === 'grant_narrowed' || parsed.data.reason === 'session_closed') {
        entry.items = [];
        entry.appliedKeys.clear();
        entry.terminalToolCalls.clear();
        entry.epoch = null;
        entry.projectionId = null;
        entry.lastSeq = 0;
        entry.status = 'revoked';
        this.notify(entry);
        return;
      }
      if (this.connection) {
        void this.startRestore(entry, gen, this.connection);
      }
    }
  }

  /**
   * 使用已预热的候选连接（Make-before-Break）原子接管订阅。
   * 前置约束：调用方已确认候选连接覆盖当前已应用水位（或已完成换代基线重建）。
   */
  swapConnection(
    newConnection: DaemonConnection,
    prewarmedSubscriptions: ReadonlyMap<string, PrewarmedSubscription>,
  ): number {
    this.connectionGeneration += 1;
    const gen = this.connectionGeneration;
    this.connection = newConnection;
    this.byRemoteId.clear();

    for (const entry of this.entries.values()) {
      const prewarmed = prewarmedSubscriptions.get(entry.sessionId);
      this.resetTransientBuffer(entry);
      entry.syncToken += 1;
      entry.syncingPromise = null;
      if (prewarmed) {
        entry.remoteSubscriptionId = prewarmed.subscriptionId;
        this.byRemoteId.set(prewarmed.subscriptionId, entry);
        if (prewarmed.reset && prewarmed.items) {
          this.replaceBaseline(
            entry,
            prewarmed.epoch,
            prewarmed.projectionId,
            prewarmed.headSeq,
            prewarmed.items,
          );
        } else if (prewarmed.items && prewarmed.items.length > 0) {
          this.applyItems(entry, prewarmed.items);
          entry.lastSeq = Math.max(entry.lastSeq, prewarmed.headSeq);
        } else {
          entry.lastSeq = Math.max(entry.lastSeq, prewarmed.headSeq);
        }
        entry.status = 'live';
        this.notify(entry);
      } else {
        entry.remoteSubscriptionId = null;
        void this.startRestore(entry, gen, newConnection);
      }
    }
    return gen;
  }

  private handleDelta(entry: OwnedEntry, gen: number, delta: TimelineDeltaEvent): void {
    if (entry.status === 'syncing' || entry.status === 'resyncing') {
      if (entry.bufferOverflowed) return;
      const bytes = utf8(JSON.stringify(delta)).length;
      if (
        entry.buffer.length + 1 > MAX_BUFFERED_DELTA_FRAMES ||
        entry.bufferedBytes + bytes > MAX_BUFFERED_DELTA_BYTES
      ) {
        entry.buffer = [];
        entry.bufferedBytes = 0;
        entry.bufferOverflowed = true;
        return;
      }
      entry.buffer.push({ event: delta, bytes });
      entry.bufferedBytes += bytes;
      return;
    }

    if (entry.status !== 'live') return;

    // 跨代直接重建
    if (entry.epoch === null || delta.epoch !== entry.epoch) {
      if (this.connection) void this.startRestore(entry, gen, this.connection);
      return;
    }
    // 幂等丢弃已覆盖帧
    if (delta.seq <= entry.lastSeq) return;
    // 严格校验连续性：prevSeq 必须等于 lastSeq，缺口或部分重叠一律重拉
    if (delta.prevSeq !== entry.lastSeq) {
      if (this.connection) void this.runResync(entry, gen, this.connection, delta.seq);
      return;
    }

    this.applyItems(entry, delta.items);
    entry.lastSeq = delta.seq;
    this.notify(entry);
  }

  private startRestore(
    entry: OwnedEntry,
    gen: number,
    connection: DaemonConnection,
  ): Promise<void> {
    entry.syncToken += 1;
    const token = entry.syncToken;
    entry.status = 'syncing';
    this.resetTransientBuffer(entry);
    this.notify(entry);

    const task = (async () => {
      const sub = TimelineSubscribeResult.parse(
        await connection.request(REMOTE_METHODS.timelineSubscribe, {
          sessionId: entry.sessionId,
          ...(entry.workspaceId ? { workspaceId: entry.workspaceId } : {}),
          mode: 'live',
        }),
      );
      if (!this.isCurrent(entry, gen, token)) return;

      if (entry.remoteSubscriptionId) this.byRemoteId.delete(entry.remoteSubscriptionId);
      entry.remoteSubscriptionId = sub.subscriptionId;
      this.byRemoteId.set(sub.subscriptionId, entry);

      await this.fetchUntilCaughtUp(entry, gen, token, connection, sub.subscriptionId);
      if (!this.isCurrent(entry, gen, token)) return;
      await this.drainBufferOrRefetch(entry, gen, token, connection, sub.subscriptionId);
      if (!this.isCurrent(entry, gen, token)) return;

      entry.status = 'live';
      const snap = this.snapshotOf(entry);
      this.notify(entry);
      for (const observer of [...entry.observers]) observer.onRestored?.(entry.sessionId, snap);
    })()
      .catch(() => {
        if (this.isCurrent(entry, gen, token)) {
          entry.status = 'idle';
          this.notify(entry);
        }
      })
      .finally(() => {
        if (entry.syncToken === token) {
          entry.syncingPromise = null;
        }
      });

    entry.syncingPromise = task;
    return task;
  }

  private runResync(
    entry: OwnedEntry,
    gen: number,
    connection: DaemonConnection,
    _targetSeq: number,
  ): Promise<void> {
    const subscriptionId = entry.remoteSubscriptionId;
    if (!subscriptionId) return this.startRestore(entry, gen, connection);

    entry.syncToken += 1;
    const token = entry.syncToken;
    entry.status = 'resyncing';
    this.resetTransientBuffer(entry);
    this.notify(entry);

    const task = (async () => {
      for (let round = 0; round < 8; round++) {
        await this.fetchUntilCaughtUp(entry, gen, token, connection, subscriptionId);
        if (!this.isCurrent(entry, gen, token)) return;

        await this.drainBufferOrRefetch(entry, gen, token, connection, subscriptionId);
        if (!this.isCurrent(entry, gen, token)) return;

        if (entry.epoch === null) return;
        const resumeRaw = await connection.request(REMOTE_METHODS.timelineResume, {
          subscriptionId,
          epoch: entry.epoch,
          throughSeq: entry.lastSeq,
        });
        if (!this.isCurrent(entry, gen, token)) return;
        const resume = TimelineResumeResult.parse(resumeRaw);
        if (resume.status === 'live') {
          entry.status = 'live';
          this.notify(entry);
          return;
        }
        if (resume.status === 'reset') {
          entry.epoch = null;
          entry.projectionId = null;
          entry.lastSeq = 0;
        }
        // behind 或 reset：进入下一轮继续追页
      }
      if (this.isCurrent(entry, gen, token)) {
        await this.startRestore(entry, gen, connection);
      }
    })()
      .catch(() => {
        if (this.isCurrent(entry, gen, token)) {
          entry.status = 'idle';
          this.notify(entry);
        }
      })
      .finally(() => {
        if (entry.syncToken === token) {
          entry.syncingPromise = null;
        }
      });

    entry.syncingPromise = task;
    return task;
  }

  private async fetchUntilCaughtUp(
    entry: OwnedEntry,
    gen: number,
    token: number,
    connection: DaemonConnection,
    subscriptionId: string,
  ): Promise<void> {
    let pageToken: string | undefined;
    let stagedReset: TimelineItem[] | null = null;
    let hasMore = true;

    while (hasMore) {
      const params: Record<string, unknown> = {
        subscriptionId,
        sessionId: entry.sessionId,
      };
      if (pageToken) {
        params.pageToken = pageToken;
      } else if (entry.epoch !== null && entry.projectionId !== null) {
        params.epoch = entry.epoch;
        params.projectionId = entry.projectionId;
        params.afterSeq = entry.lastSeq;
      }

      const raw = await connection.request(REMOTE_METHODS.timelineFetch, params);
      if (!this.isCurrent(entry, gen, token)) return;
      const page = TimelineFetchResult.parse(raw);

      if (page.mode === 'reset') {
        stagedReset ??= [];
        stagedReset.push(...page.items);
        hasMore = page.hasMore;
        pageToken = page.nextPageToken;
        if (!hasMore) {
          this.replaceBaseline(entry, page.epoch, page.projectionId, page.headSeq, stagedReset);
          stagedReset = null;
        }
      } else {
        this.applyItems(entry, page.items);
        entry.epoch = page.epoch;
        entry.projectionId = page.projectionId;
        entry.lastSeq = Math.max(entry.lastSeq, page.throughSeq);
        hasMore = page.hasMore;
        pageToken = page.nextPageToken;
      }
    }
  }

  private async drainBufferOrRefetch(
    entry: OwnedEntry,
    gen: number,
    token: number,
    connection: DaemonConnection,
    subscriptionId: string,
  ): Promise<void> {
    for (let guard = 0; guard < 8; guard++) {
      if (entry.bufferOverflowed) {
        this.resetTransientBuffer(entry);
        await this.fetchUntilCaughtUp(entry, gen, token, connection, subscriptionId);
        if (!this.isCurrent(entry, gen, token)) return;
        continue;
      }
      if (entry.buffer.length === 0) return;

      const frames = entry.buffer;
      this.resetTransientBuffer(entry);
      let needsRefetch = false;

      for (const { event } of frames) {
        if (entry.epoch === null || event.epoch !== entry.epoch) {
          needsRefetch = true;
          break;
        }
        if (event.seq <= entry.lastSeq) continue;
        if (event.prevSeq !== entry.lastSeq) {
          needsRefetch = true;
          break;
        }
        this.applyItems(entry, event.items);
        entry.lastSeq = event.seq;
      }

      if (needsRefetch) {
        await this.fetchUntilCaughtUp(entry, gen, token, connection, subscriptionId);
        if (!this.isCurrent(entry, gen, token)) return;
        continue;
      }
      if (entry.buffer.length === 0 && !entry.bufferOverflowed) return;
    }
  }

  private replaceBaseline(
    entry: OwnedEntry,
    epoch: number,
    projectionId: string,
    headSeq: number,
    items: readonly TimelineItem[],
  ): void {
    entry.epoch = epoch;
    entry.projectionId = projectionId;
    entry.lastSeq = headSeq;
    entry.items = [];
    entry.appliedKeys.clear();
    entry.terminalToolCalls.clear();
    this.applyItems(entry, items);
  }

  private applyItems(entry: OwnedEntry, items: readonly TimelineItem[]): void {
    for (const item of items) {
      const key = itemKey(item);
      if (entry.appliedKeys.has(key)) continue;
      if (item.kind === 'tool_call' && item.toolCallId) {
        if (entry.terminalToolCalls.has(item.toolCallId) && !item.terminal) {
          // 终态不可被迟到的非终态更新覆盖
          continue;
        }
        if (item.terminal) {
          entry.terminalToolCalls.add(item.toolCallId);
        }
      }
      entry.appliedKeys.add(key);
      entry.items.push(item);
    }
  }

  private resetTransientBuffer(entry: OwnedEntry): void {
    entry.buffer = [];
    entry.bufferedBytes = 0;
    entry.bufferOverflowed = false;
  }

  private isCurrent(entry: OwnedEntry, gen: number, token: number): boolean {
    return (
      gen === this.connectionGeneration &&
      entry.syncToken === token &&
      this.entries.get(entry.sessionId) === entry
    );
  }

  private snapshotOf(entry: OwnedEntry): TimelineViewState {
    return {
      sessionId: entry.sessionId,
      epoch: entry.epoch,
      projectionId: entry.projectionId,
      lastSeq: entry.lastSeq,
      items: [...entry.items],
      status: entry.status,
    };
  }

  private notify(entry: OwnedEntry): void {
    const snap = this.snapshotOf(entry);
    for (const observer of [...entry.observers]) {
      observer.onStateChange(snap);
    }
  }
}
