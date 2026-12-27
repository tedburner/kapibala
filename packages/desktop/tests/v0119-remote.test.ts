import type { ViewExternalSnapshot } from '@kiturone/kapibala-host/view-model';
import {
  ExternalAttachParams,
  RemoteExternalDelta,
  RemoteExternalSnapshot,
} from '@kiturone/kapibala-protocol/remote';
import { expect, it, vi } from 'vitest';
import { RemoteExternalCoordinator } from '../src/agent-host/remote/external.js';
import { validExternalEvent } from '../src/main/remote/external-event.js';
import {
  externalFeatures,
  externalFrameHandler,
  installBaseline,
} from '../src/renderer/remote/external-frames.js';

it.each([false, true])(
  '远程 v2 附着、宿主脱敏投影、协议解析和页面归约，协商增量 %s',
  async (deltas) => {
    const frames: Array<{ method: string; params: Record<string, unknown> }> = [];
    let send!: (snap: ViewExternalSnapshot) => void;
    const snapshot = (sequence: number, ids: string[]) =>
      ({
        sequence,
        session: {
          id: 's',
          harnessId: 'fake',
          harnessName: 'ACP',
          transport: 'acp',
          title: 'test',
          status: 'idle',
          canContinue: true,
          pendingApprovalCount: 0,
          createdAt: 1,
          updatedAt: 1,
        },
        messages: ids.map((id) => ({
          id,
          role: 'user',
          persisted: true,
          state: 'completed',
          blocks: [
            { kind: 'text', id: 'b', text: `${id} SECRET`, state: 'completed', revision: 1 },
          ],
        })),
        approvals: [],
        notices: [],
      }) as unknown as ViewExternalSnapshot;
    const host = {
      settings: { captureRedactor: () => (s: string) => s.replace('SECRET', 'hidden') },
      grants: { allowsWorkspace: () => true },
      workspaces: { get: () => ({ root: '/fixture' }) },
      external: {
        getSnapshot: () => snapshot(1, ['a']),
        subscribeSession: (_: string, cb: typeof send) => {
          send = cb;
          return () => {};
        },
      },
      emit: (frame: (typeof frames)[number]) => {
        frames.push(frame);
        return true;
      },
    };
    const coordinator = new RemoteExternalCoordinator(
      host as unknown as ConstructorParameters<typeof RemoteExternalCoordinator>[0],
      () => {},
      () => {},
    );
    const context = { connection: { connectionId: 'link' } } as Parameters<
      typeof coordinator.attach
    >[0];
    const caps = await externalFeatures({
      call: async () => ({ features: deltas ? ['external_delta'] : ['timeline'] }),
    } as unknown as Parameters<typeof externalFeatures>[0]);
    const input = { workspaceId: 'workspace', sessionId: 's', ...caps };
    if (!deltas) expect(Object.keys(input)).toEqual(['workspaceId', 'sessionId']);
    const initial = RemoteExternalSnapshot.parse(
      coordinator.attach(context, ExternalAttachParams.parse(input), 'device'),
    );
    const baseline = { current: initial };
    const subscription = { current: initial.subscriptionId };
    const resync = vi.fn(async () => {});
    const apply = externalFrameHandler(
      baseline,
      subscription,
      (s) => {
        installBaseline(baseline, s, subscription.current);
      },
      resync,
    );
    send(snapshot(4, ['b', 'a']));
    send(snapshot(6, ['c', 'b']));
    send(snapshot(9, ['d', 'c']));
    expect(frames.length).toBe(3);
    const receive = (i: number) => {
      const { method, params } = frames[i]!;
      expect(method).toBe(deltas ? 'external.delta' : 'external.snapshotChanged');
      expect(JSON.stringify(params)).not.toContain('SECRET');
      const { subscriptionId, ...rest } = params;
      expect(subscriptionId).toBe(subscription.current);
      const data = deltas ? RemoteExternalDelta.parse(rest) : RemoteExternalSnapshot.parse(params);
      expect(validExternalEvent(method, subscription.current!, data)).toBe(true);
      apply(data, deltas);
    };
    receive(0);
    expect(baseline.current.messages.map((m) => m.id)).toEqual(['b', 'a']);
    receive(2);
    if (deltas) {
      expect(resync).toHaveBeenCalledWith('s');
      expect(baseline.current.sequence).toBe(4);
    } else expect(baseline.current.messages.map((m) => m.id)).toEqual(['d', 'c']);
    coordinator.releaseConnection('link');
  },
);
