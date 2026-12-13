import { type PresentationState, selectMessages } from '@kiturone/kapibala-host/view-model';
import { type RefObject, useCallback } from 'react';
import type { RemoteMessage } from '../../shared/remote-window.js';
import type { RemoteWindowBridge } from './bridge.js';
import type { RemoteClientState } from './remote-model.js';

/** 旧订阅的分页响应直接丢弃，保留当前订阅在等待期间收到的全部增量。 */
export function useRemoteHistory(
  bridge: RemoteWindowBridge | undefined,
  stateRef: RefObject<RemoteClientState>,
  subscription: RefObject<string | undefined>,
  presentation: RefObject<PresentationState | undefined>,
  patch: (next: Partial<RemoteClientState>) => void,
  fail: (error: unknown) => void,
) {
  return useCallback(async (): Promise<void> => {
    const cursor = stateRef.current.historyCursor;
    const id = subscription.current;
    if (!bridge || !cursor || !id || !presentation.current) return;
    patch({ busy: true, error: undefined });
    try {
      const page = (await bridge.call('session.history', {
        subscriptionId: id,
        cursor,
      })) as { messages: RemoteMessage[]; nextCursor?: string };
      const current = presentation.current;
      if (subscription.current !== id || !current) return;
      const known = new Set(current.order);
      const fresh = page.messages.filter((message) => !known.has(message.id));
      presentation.current = {
        ...current,
        messages: [...fresh, ...current.messages],
        order: [...fresh.map((message) => message.id), ...current.order],
      };
      patch({
        messages: selectMessages(presentation.current),
        ...(page.nextCursor ? { historyCursor: page.nextCursor } : { historyCursor: undefined }),
        truncated: Boolean(page.nextCursor),
        busy: false,
      });
    } catch (error) {
      if (subscription.current === id) fail(error);
    }
  }, [bridge, fail, patch, stateRef, subscription, presentation]);
}
