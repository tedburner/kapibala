import {
  REMOTE_EVENTS,
  RemoteExternalDelta,
  RemoteExternalSnapshot,
} from '@kiturone/kapibala-protocol/remote';
/** v2 快照可能重复携带订阅 ID，要求与信封一致。差分仅使用信封 ID，旧端未知事件不进入页面。 */
export function validExternalEvent(method: string, subscriptionId: string | null, params: unknown) {
  if (method !== REMOTE_EVENTS.externalDelta && method !== REMOTE_EVENTS.externalSnapshotChanged)
    return true;
  if (!subscriptionId) return false;
  const parsed = (
    method === REMOTE_EVENTS.externalDelta ? RemoteExternalDelta : RemoteExternalSnapshot
  ).safeParse(params);
  if (!parsed.success) return false;
  return (
    !('subscriptionId' in parsed.data) ||
    parsed.data.subscriptionId === undefined ||
    parsed.data.subscriptionId === subscriptionId
  );
}
