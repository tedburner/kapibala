import { mergeMessages } from '../../shared/external-delta.js';
import type { RemoteExternalDelta, RemoteExternalSnapshot } from '../../shared/remote-window.js';
import type { RemoteWindowBridge } from './bridge.js';
/** 收到失配的差分时重新附着。只接受当前订阅对应的快照和会话。 */
export function externalFrameHandler(
  baseline: { current?: RemoteExternalSnapshot },
  subscription: { current?: string },
  applyExternalSnapshot: (s: RemoteExternalSnapshot) => void,
  selectExternalSession: (id: string) => Promise<void>,
) {
  return (raw: unknown, delta: boolean) => {
    const prev = baseline.current;
    if (!prev || prev.subscriptionId !== subscription.current) return;
    if (!delta) {
      const full = raw as RemoteExternalSnapshot;
      if (full.session.id === prev.session.id)
        applyExternalSnapshot({ ...full, subscriptionId: subscription.current });
      return;
    }
    const frame = raw as RemoteExternalDelta;
    if (frame.sequence < prev.sequence) return;
    try {
      const {
        messageOrder: _,
        removedMessageIds: __,
        upsertedMessages: ___,
        baseSequence: ____,
        ...rest
      } = frame;
      applyExternalSnapshot({ ...rest, messages: mergeMessages(prev, frame) });
    } catch {
      void selectExternalSession(prev.session.id);
    }
  };
}
/** 旧主机严格校验参数，只有明确声明支持后才请求增量，创建会话不重试。 */
export async function externalFeatures(bridge: RemoteWindowBridge) {
  const caps = (await bridge.call('remote.capabilities', {}).catch(() => undefined)) as
    | { features?: string[] }
    | undefined;
  return caps?.features?.includes('external_delta') ? { deltas: true } : {};
}

/** 并发的操作回执可能落后于推送，仅当前订阅内比较水位。 */
export function installBaseline(
  baseline: { current?: RemoteExternalSnapshot },
  snap: RemoteExternalSnapshot,
  subscriptionId?: string,
) {
  const last = baseline.current;
  if (
    last &&
    subscriptionId === last.subscriptionId &&
    last.session.id === snap.session.id &&
    snap.sequence < last.sequence
  )
    return false;
  baseline.current = { ...snap, subscriptionId };
  return true;
}
