import type { EventLogger } from '@kiturone/kapibala';
import { v0117HostApi } from '@kiturone/kapibala-host/internal';
import type { Output, Params } from '../shared/contracts.js';
import { resolveSteerTarget } from '../shared/contracts/browser-steer.js';
import type { Slot } from './session-kernel/types.js';

/** 仅由 Main 控制端口绑定已打开的本地会话，冻结的工具快照也必须逐次复核文档代次。 */
export class BrowserBinding {
  private bound?: { slot: Slot; owner: string };
  execute?: (p: Params<'browser.execute'>) => Promise<Output<'browser.execute'>>;
  bind(
    p: Params<'browser.bind'>,
    find: (ws: string, id: string) => Slot | undefined,
    logger: EventLogger,
  ) {
    const current = this.bound;
    if (!p.active && p.owner !== current?.owner) return {};
    current?.slot.handle.session.tools.unregisterSource('desktop-browser');
    this.bound = undefined;
    const target = resolveSteerTarget(null, p.sessionKey);
    if (!p.active || !target || !this.execute) return {};
    const slot = find(target.workspaceId, target.sessionId);
    if (!slot || slot.closing || slot.remoteOnly) return {};
    const call = async (action: Params<'browser.execute'>['action']) => {
      if (
        this.bound?.owner !== p.owner ||
        !this.execute ||
        slot.closing ||
        !slot.run ||
        slot.run.phase !== 'running' ||
        slot.watchRunId === slot.run.runId ||
        slot.remoteRunId === slot.run.runId
      )
        throw new Error('BROWSER_UNAVAILABLE');
      return this.execute({ owner: p.owner, action });
    };
    const service = new v0117HostApi.HostBrowserService({
      logger,
      bridge: {
        getState: async () => (await call({ kind: 'snapshot' })).state!,
        getDiagnostics: async () => (await call({ kind: 'diagnostics' })).diagnostics!,
        captureScreenshot: async () => (await call({ kind: 'screenshot' })).shot ?? null,
        navigate: async (url) => (await call({ kind: 'navigate', url })).state!,
        interact: async (input) => (await call({ kind: 'interact', input })).interaction!,
      },
    });
    slot.handle.session.tools.replaceSource('desktop-browser', [
      ...v0117HostApi.createHostBrowserTools(service, slot.scope.sessionId),
    ]);
    this.bound = { slot, owner: p.owner };
    return {};
  }
}
