import {
  REMOTE_METHODS,
  TimelineFetchResult,
  type TimelineItem,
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
): Promise<Map<string, PrewarmedSubscription>> {
  const prewarmed = new Map<string, PrewarmedSubscription>();
  for (const sessionId of sessionIds) {
    const current = getState(sessionId);
    const sub = TimelineSubscribeResult.parse(
      await conn.request(REMOTE_METHODS.timelineSubscribe, {
        sessionId,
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
          page.reason !== 'initial' ||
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
