import type { DesktopAPI, Notification, Params } from '../../shared/contracts.js';
import { applyExternalDelta } from '../../shared/external-delta.js';

/** 在发起订阅前挂载临时监听，同一订阅 ID 重拉会原子替换旧流。缓冲过载或失效时丢弃差分重建基线。 */
export async function subscribeExternal(api: DesktopAPI, input: Params<'external.subscribe'>) {
  const early: Extract<Notification, { type: 'external.delta' }>[] = [];
  let invalid = false;
  const off = api.onEvent((event) => {
    if (
      (event.type === 'external.delta' || event.type === 'external.snapshotInvalidated') &&
      event.subscriptionId === input.subscriptionId
    ) {
      if (event.type === 'external.snapshotInvalidated' || early.length >= 64) invalid = true;
      else early.push(event);
    }
  });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      early.length = 0;
      invalid = false;
      let snap = await api.external.subscribe(input);
      if (invalid) continue;
      try {
        for (const frame of early)
          if (frame.sequence > snap.sequence) snap = applyExternalDelta(snap, frame);
        return snap;
      } catch {
        /* 仅在完整基线可用后交给页面。 */
      }
    }
    throw new Error('EXTERNAL_RESYNC_REQUIRED');
  } catch (error) {
    void api.external.unsubscribe(input.subscriptionId).catch(() => {});
    throw error;
  } finally {
    off();
  }
}
