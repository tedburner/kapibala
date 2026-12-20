import { REMOTE_EVENTS, type TimelineSubscribeParams } from '@kiturone/kapibala-protocol/remote';
import type { TimelineDeliveryPeer } from '../../daemon/timeline/hub.js';
import type { TimelineSource } from '../../daemon/timeline/source.js';
import type { Lane } from '../../shared/wire-peer.js';
import type { Subscription } from './subscription.js';
/** 保存与当前原生订阅绑定的槽位投影。单独订阅保留旧流，只有联合附着的客户端使用单路正文。 */
export function subscribeRemoteTimeline(
  source: TimelineSource,
  native: Subscription,
  slotId: string,
  generation: number,
  request: TimelineSubscribeParams | undefined,
  delivery: {
    active: () => boolean;
    send: (method: string, id: string, data: Record<string, unknown>, lane: Lane) => unknown;
    invalidate: () => void;
  },
) {
  const { sessionId, mode } = request ?? { sessionId: native.conversationId, mode: 'readonly' };
  const projectionId = `remote:${generation}:${slotId}`;
  const peer = remoteTimelinePeer(
    native.connectionId,
    sessionId,
    delivery.active,
    delivery.send,
    delivery.invalidate,
  );
  const sub = source.hub.subscribe({
    sessionId: slotId,
    subject: native.deviceKey,
    projectionId,
    mode,
    peer,
    projectItem: source.project,
  });
  native.timeline = { id: sub.subscriptionId, sessionId, projectionId, peer, exclusive: !request };
  return { ...sub, sessionId };
}

/** 独立记录每个远程订阅的在途字节。投递失败时撤销原生订阅，避免无后续事件时静默停在旧水位。 */
function remoteTimelinePeer(
  connectionId: string,
  sessionId: string,
  active: () => boolean,
  send: (method: string, id: string, data: Record<string, unknown>, lane: Lane) => unknown,
  invalidate: () => void,
): TimelineDeliveryPeer {
  let pending = 0;
  const drains = new Set<() => void>();
  return {
    peerId: connectionId,
    bufferedBytes: () => pending,
    canAccept: (bytes) => pending + bytes <= 512 * 1024,
    onDrain: (fn) => {
      drains.add(fn);
      return () => drains.delete(fn);
    },
    emit: (method, id, _seq, params) => {
      if (!active()) return;
      const payload = params as {
        items?: readonly import('@kiturone/kapibala-protocol/remote').TimelineItem[];
      };
      const data = {
        ...payload,
        sessionId,
        ...(payload.items ? { items: payload.items.map((item) => ({ ...item, sessionId })) } : {}),
      };
      const size = Buffer.byteLength(JSON.stringify(data));
      const lane: Lane =
        method === REMOTE_EVENTS.timelineInvalidated ||
        method === REMOTE_EVENTS.timelineResyncRequired
          ? 'control'
          : 'data';
      pending += size;
      void Promise.resolve(send(method, id, data, lane))
        .then(
          (ok) => {
            // 最后一帧可能没有后续序号暴露缺口，数据和控制投递失败均要求重新附着。
            if (ok === false) invalidate();
          },
          () => invalidate(),
        )
        .finally(() => {
          pending = Math.max(0, pending - size);
          if (pending <= 256 * 1024) for (const fn of [...drains]) fn();
        });
    },
  };
}
