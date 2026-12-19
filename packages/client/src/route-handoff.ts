import { TimelineFetchResult, TimelineSubscribeResult } from '@kiturone/kapibala-protocol/remote';

type Link = { request(method: string, params: unknown): Promise<unknown> };
type Session = { workspaceId: string; conversationId: string; sessionEpoch: number };

/** 候选只读附着并双向核对最后水位。移动端必须复用已有订阅，宿主只允许每连接一个时间线。失败由调用方关闭候选。 */
export async function verifyHandoff(
  active: Link,
  next: Link,
  attached: Session,
  current?: TimelineSubscribeResult,
) {
  const { workspaceId, conversationId: sessionId } = attached;
  const params = { workspaceId, sessionId, mode: 'readonly' };
  const old =
    current ?? TimelineSubscribeResult.parse(await active.request('timeline.subscribe', params));
  let temporary: string | undefined;
  try {
    if (old.sessionId !== sessionId) return false;
    const snapshot = (await next.request('session.attach', {
      workspaceId,
      conversationId: sessionId,
    })) as Session & { subscriptionId: string };
    temporary = snapshot.subscriptionId;
    if (
      !temporary ||
      snapshot.workspaceId !== workspaceId ||
      snapshot.conversationId !== sessionId ||
      snapshot.sessionEpoch !== attached.sessionEpoch
    )
      return false;
    const sub = TimelineSubscribeResult.parse(await next.request('timeline.subscribe', params));
    if (
      sub.sessionId !== sessionId ||
      sub.epoch !== old.epoch ||
      sub.projectionId !== old.projectionId ||
      sub.headSeq < old.headSeq
    )
      return false;
    const read = async (
      link: Link,
      { subscriptionId, headSeq, epoch, projectionId }: TimelineSubscribeResult,
    ) => {
      const page = TimelineFetchResult.parse(
        await link.request('timeline.fetch', {
          subscriptionId,
          sessionId,
          epoch,
          projectionId,
          afterSeq: headSeq,
          limit: 1,
        }),
      );
      return (
        page.mode === 'delta' &&
        page.epoch === epoch &&
        page.projectionId === projectionId &&
        page.prevSeq === headSeq &&
        page.headSeq === sub.headSeq
      );
    };
    return (await read(next, sub)) && (await read(active, old));
  } finally {
    await Promise.all([
      !current && active.request('timeline.unsubscribe', { subscriptionId: old.subscriptionId }),
      temporary && next.request('session.detach', { subscriptionId: temporary }),
    ]);
  }
}
