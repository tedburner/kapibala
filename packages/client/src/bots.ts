import { type RemoteBotSummary, RemoteBotsListResult } from '@kiturone/kapibala-protocol/remote';

/** 本地或远端 Bot 增量变更事件。 */
export interface BotsChangeDelta {
  readonly revision: number;
  readonly kind: 'upsert' | 'remove' | 'invalidate';
  readonly bot?: RemoteBotSummary;
  readonly botId?: string;
}

/** 增量合并结果；当水位跳跃或收到失效信号时要求调用方重拉全量快照。 */
export interface BotsMergeResult {
  readonly applied: boolean;
  readonly resyncRequired: boolean;
  readonly watermark: number;
}

/**
 * 客户端 Bot 状态存储：与会话时间线解耦，支持单调水位增量合并、重复丢弃、跳跃重拉与撤权清空。
 */
export class BotsStore {
  private readonly items = new Map<string, RemoteBotSummary>();
  private watermark = 0;

  /** 当前已提交的持久化水位。 */
  get currentWatermark(): number {
    return this.watermark;
  }

  /** 应用全量快照；普通刷新要求水位不倒退，重连或换代可传 `force = true` 重置基线。 */
  applySnapshot(
    bots: readonly RemoteBotSummary[],
    watermark: number,
    options?: { readonly force?: boolean },
  ): boolean {
    if (!options?.force && watermark < this.watermark) return false;
    this.items.clear();
    for (const bot of bots) {
      this.items.set(bot.botId, bot);
    }
    this.watermark = watermark;
    return true;
  }

  /** 合并单条增量事件：丢弃重复、按序合入、水位跳跃或全量失效时返回 `resyncRequired`。 */
  applyChange(delta: BotsChangeDelta): BotsMergeResult {
    if (delta.revision <= this.watermark) {
      return { applied: false, resyncRequired: false, watermark: this.watermark };
    }
    if (delta.kind === 'invalidate' || delta.revision > this.watermark + 1) {
      return { applied: false, resyncRequired: true, watermark: this.watermark };
    }
    if (delta.kind === 'upsert') {
      if (!delta.bot) {
        return { applied: false, resyncRequired: true, watermark: this.watermark };
      }
      this.items.set(delta.bot.botId, delta.bot);
    } else if (delta.kind === 'remove') {
      if (!delta.botId) {
        return { applied: false, resyncRequired: true, watermark: this.watermark };
      }
      this.items.delete(delta.botId);
    }
    this.watermark = delta.revision;
    return { applied: true, resyncRequired: false, watermark: this.watermark };
  }

  /** 撤权或断开连接时立即清空全部缓存，避免残留未授权数据。 */
  clear(): void {
    this.items.clear();
    this.watermark = 0;
  }

  /** 读取当前可见 Bot 摘要列表。 */
  list(): readonly RemoteBotSummary[] {
    return [...this.items.values()];
  }

  /** 按 ID 查询单个 Bot 摘要。 */
  get(botId: string): RemoteBotSummary | undefined {
    return this.items.get(botId);
  }

  /** 聚合当前可见 Bot 的待审事项总数（收件箱 + 记忆提议）。 */
  pendingTotal(): number {
    let total = 0;
    for (const bot of this.items.values()) {
      total += bot.pendingInboxCount + bot.pendingProposalCount;
    }
    return total;
  }
}

/**
 * 观察远端主机的只读 Bot 摘要。
 * 旧主机未声明 `bots_read` 能力时不发起请求；收到失效通知可调用返回的 `refresh()` 立即复拉。
 */
export function observeRemoteBots(
  request: (
    method: 'remote.capabilities' | 'bots.list',
    params: Record<string, never>,
  ) => Promise<unknown>,
  update: (bots: readonly RemoteBotSummary[]) => void,
) {
  let closed = false;
  let enabled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let probeRetries = 0;
  const maxProbeRetries = 4;

  const read = async () => {
    if (closed || !enabled) return;
    try {
      const { bots } = RemoteBotsListResult.parse(await request('bots.list', {}));
      if (!closed) update(bots);
    } catch {
      if (!closed) update([]);
    }
    if (!closed) {
      clearTimeout(timer);
      timer = setTimeout(read, 10_000);
    }
  };

  const probe = () => {
    if (closed) return;
    void request('remote.capabilities', {})
      .then((raw) => {
        if (closed) return;
        const caps = raw as { features?: unknown };
        if (Array.isArray(caps?.features) && caps.features.includes('bots_read')) {
          enabled = true;
          return read();
        }
      })
      .catch(() => {
        if (closed) return;
        update([]);
        if (probeRetries < maxProbeRetries) {
          const delay = 2000 * 2 ** probeRetries++;
          timer = setTimeout(probe, delay);
        }
      });
  };

  probe();
  return {
    refresh: () => {
      if (!closed && enabled) void read();
    },
    stop: () => {
      closed = true;
      clearTimeout(timer);
    },
  };
}
