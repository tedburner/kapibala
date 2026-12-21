import {
  REMOTE_EVENTS,
  REMOTE_METHODS,
  TimelineFetchResult,
  type TimelineItem,
  TimelineResumeResult,
  TimelineSubscribeResult,
} from '@kiturone/kapibala-protocol/remote';
import type { DaemonConnection, TimelineViewState } from './types.js';

/** 切回候选连接上已完成预热追平的订阅快照。 */
export interface PrewarmedSubscription {
  readonly subscriptionId: string;
  readonly epoch: number;
  readonly projectionId: string;
  readonly headSeq: number;
  readonly items?: readonly TimelineItem[];
  readonly reset?: boolean;
}

/**
 * 在 Make-before-Break 候选连接上以 `mode = 'readonly'` 预热所有已登记会话并追平至当前切换水位。
 */
export async function prewarmCandidateSubscriptions(
  conn: DaemonConnection,
  sessionIds: readonly string[],
  getState: (sessionId: string) => TimelineViewState | undefined,
  getWorkspaceId?: (sessionId: string) => string | undefined,
): Promise<Map<string, PrewarmedSubscription>> {
  const prewarmed = new Map<string, PrewarmedSubscription>();
  for (const sessionId of sessionIds) {
    const current = getState(sessionId);
    const workspaceId = getWorkspaceId?.(sessionId);
    const sub = TimelineSubscribeResult.parse(
      await conn.request(REMOTE_METHODS.timelineSubscribe, {
        sessionId,
        ...(workspaceId ? { workspaceId } : {}),
        mode: 'readonly',
      }),
    );
    let pageToken: string | undefined;
    let hasMore = true;
    const collected: TimelineItem[] = [];
    let reset = false;
    let epoch = current?.epoch ?? 0;
    let projectionId = current?.projectionId ?? '';
    let headSeq = current?.lastSeq ?? 0;

    while (hasMore) {
      const params: Record<string, unknown> = { subscriptionId: sub.subscriptionId, sessionId };
      if (pageToken) {
        params.pageToken = pageToken;
      } else if (current && current.epoch !== null && current.projectionId !== null) {
        params.epoch = current.epoch;
        params.projectionId = current.projectionId;
        params.afterSeq = current.lastSeq;
      }
      const page = TimelineFetchResult.parse(
        await conn.request(REMOTE_METHODS.timelineFetch, params),
      );
      if (page.hasMore && !page.nextPageToken) throw new Error('INVALID_PAGE');
      if (
        page.mode === 'reset' &&
        (!reset ||
          !pageToken ||
          page.epoch !== epoch ||
          page.projectionId !== projectionId ||
          page.headSeq !== headSeq)
      )
        collected.length = 0;
      epoch = page.epoch;
      projectionId = page.projectionId;
      headSeq = page.mode === 'reset' ? page.headSeq : Math.max(headSeq, page.throughSeq);
      if (page.mode === 'reset') reset = true;
      collected.push(...page.items);
      hasMore = page.hasMore;
      pageToken = page.nextPageToken;
    }

    prewarmed.set(sessionId, {
      subscriptionId: sub.subscriptionId,
      epoch,
      projectionId,
      headSeq,
      items: collected,
      reset,
    });
  }
  return prewarmed;
}

/** 校验候选预热结果是否仍覆盖活跃订阅水位；已完成换代/投影重置基线时允许原子替换旧视图。 */
export function isPrewarmedStale(
  sessionIds: readonly string[],
  prewarmed: ReadonlyMap<string, PrewarmedSubscription>,
  getState: (sessionId: string) => TimelineViewState | undefined,
): boolean {
  if (sessionIds.length !== prewarmed.size) return true;
  return sessionIds.some((id) => {
    const view = getState(id);
    const next = prewarmed.get(id);
    if (!view || view.status !== 'live' || !next) return true;
    if (next.reset) return false;
    return (
      next.epoch !== view.epoch ||
      next.projectionId !== view.projectionId ||
      next.headSeq < view.lastSeq
    );
  });
}

/**
 * 在候选连接上执行预热并监测预热窗口内是否出现 Timeline 失效/断连或水位落后。
 * 返回 `{ prewarmed, changed, stale }`，失败时返回 `null`。
 */
export async function runCandidatePrewarm(
  conn: DaemonConnection,
  getSessionIds: () => readonly string[],
  getState: (sessionId: string) => TimelineViewState | undefined,
  getWorkspaceId?: (sessionId: string) => string | undefined,
): Promise<{
  readonly prewarmed: Map<string, PrewarmedSubscription>;
  readonly changed: boolean;
  readonly stale: boolean;
} | null> {
  let changed = false;
  const off = conn.onEvent((m) => {
    if (
      m === REMOTE_EVENTS.timelineDelta ||
      m === REMOTE_EVENTS.timelineInvalidated ||
      m === REMOTE_EVENTS.timelineResyncRequired
    ) {
      changed = true;
    }
  });
  const offClose = conn.onClose(() => {
    changed = true;
  });
  try {
    const prewarmed = await prewarmCandidateSubscriptions(
      conn,
      getSessionIds(),
      getState,
      getWorkspaceId,
    );
    const stale = isPrewarmedStale(getSessionIds(), prewarmed, getState);
    return { prewarmed, changed, stale };
  } catch {
    return null;
  } finally {
    off();
    offClose();
  }
}

/** 将已预热的只读候选订阅通过 `timeline.resume` 升级为 `live`；异常或不支持 resume 时静默返回 null。 */
export async function resumePrewarmedSubscription(
  conn: DaemonConnection,
  subscriptionId: string,
  epoch: number,
  throughSeq: number,
): Promise<TimelineResumeResult | null> {
  try {
    const raw = await conn.request(REMOTE_METHODS.timelineResume, {
      subscriptionId,
      epoch,
      throughSeq,
    });
    const parsed = TimelineResumeResult.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
