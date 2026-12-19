import type { RemoteLinkPhase } from '../../shared/remote-window.js';
import { RemoteHostClient } from './client.js';
import type { PairedHost } from './hosts.js';
import type { RemoteWindowManagerDeps } from './windows.js';
/** 一个已认证出站实例独立持有重试计时器，切线后旧实例回调立即失效。 */
export interface LinkRuntime {
  readonly client: RemoteHostClient;
  candidate?: PairedHost;
  phase: RemoteLinkPhase;
  reason?: string;
  retryTimer?: ReturnType<typeof setTimeout>;
  retryDelayMs?: number;
  probeTimer?: ReturnType<typeof setTimeout>;
  probing?: RemoteHostClient;
  pendingRoutes?: PairedHost['routes'];
  inFlight: number;
  revision: number;
  attached?: { workspaceId: string; conversationId: string; sessionEpoch: number };
  external?: boolean;
  blocked?: boolean;
  reschedule?: () => void;
}

/** 候选直到认证通过才落盘，旧代事件不能覆盖当前主机路由或会话。 */
export function createOutboundLink(
  host: PairedHost,
  invitationCode: Uint8Array | undefined,
  ctx: {
    deps: RemoteWindowManagerDeps;
    links: Map<string, LinkRuntime>;
    sessionsOfHost: (hostId: string) => { subscriptions: Set<string> }[];
    broadcastPhase: (id: string, phase: RemoteLinkPhase, reason?: string) => void;
    broadcastEvent: (id: string, method: string, sub: string | null, params: unknown) => void;
    shouldAutoRetry: (reason?: string) => boolean;
    scheduleAutoRetry: (id: string, runtime: LinkRuntime) => void;
  },
): LinkRuntime {
  const identity = ctx.deps.identity();
  const current = () => ctx.links.get(host.hostId) === runtime;
  // 构造期不启动握手，回调仅接受本次登记仍有效的连接。
  const client = new RemoteHostClient({
    url: host.url,
    // 本机回环测试主机不属于可分发的私网邀请，仅兼容尚无路由修订的旧记录。
    routes:
      host.routes.revision === 0 && host.url.startsWith('ws://127.0.0.1:')
        ? undefined
        : host.routes,
    onRoutesUpdated: (routes) => {
      if (!current()) {
        // 预热期间的认证快照仅暂存，已取消或已被替代的探测不参与路由更新。
        if (
          ctx.links.get(host.hostId)?.probing === client &&
          routes.revision > (runtime.pendingRoutes?.revision ?? host.routes.revision)
        )
          runtime.pendingRoutes = routes;
        return;
      }
      if (!runtime.candidate) {
        if (ctx.deps.hosts.updateRoutes(host.hostId, routes)) schedule();
        return;
      }
      if (routes.revision <= runtime.candidate.routes.revision) return;
      runtime.candidate = {
        ...runtime.candidate,
        routes,
        url: routes.lan?.url ?? routes.tailscale?.url ?? routes.relay?.url ?? '',
        relayUrl: routes.relay?.url,
        relayRouteId: routes.relay?.routeId,
      };
    },
    ...(host.relayUrl && host.relayRouteId
      ? {
          relayUrl: host.relayUrl,
          relayRouteId: host.relayRouteId,
        }
      : {}),
    hostStaticKey: host.hostStaticKey,
    deviceSecretKey: identity.deviceSecretKey,
    deviceName: ctx.deps.deviceName,
    ...(invitationCode ? { invitationCode } : {}),
    onRelayRoute: (route) => {
      if (ctx.links.get(host.hostId) !== runtime) return;
      const current = runtime.candidate ?? ctx.deps.hosts.get(host.hostId);
      if (
        !current ||
        current.routes.revision > 0 ||
        (current.relayUrl === route?.relayUrl && current.relayRouteId === route?.relayRouteId)
      )
        return;
      const updated = {
        ...current,
        routes: {
          ...current.routes,
          relay: route
            ? { url: route.relayUrl, routeId: route.relayRouteId, updatedAt: Date.now() }
            : undefined,
        },
        relayUrl: route?.relayUrl,
        relayRouteId: route?.relayRouteId,
      };
      // 握手队列可能在 connected 回调前同步交付首个事件，候选仍须等认证成功才落盘。
      if (runtime.candidate) runtime.candidate = updated;
      else ctx.deps.hosts.upsert({ ...updated, lastSeenAt: current.lastSeenAt ?? undefined });
    },
    onPhase: (phase, reason) => {
      if (ctx.links.get(host.hostId) !== runtime) return;
      if (phase === 'connected') {
        schedule();
        if (runtime.retryTimer) {
          clearTimeout(runtime.retryTimer);
          runtime.retryTimer = undefined;
        }
        runtime.retryDelayMs = undefined;
        if (runtime.candidate) {
          ctx.deps.hosts.upsert({ ...runtime.candidate, lastSeenAt: Date.now() });
          runtime.candidate = undefined;
        } else ctx.deps.hosts.touch(host.hostId);
      } else {
        stopProbe(runtime);
        for (const session of ctx.sessionsOfHost(host.hostId)) session.subscriptions.clear();
      }
      // 重配失败恢复已保存地址，避免失败的候选禁用原主机的打开和重连入口。
      if (phase === 'failed' && runtime.candidate && ctx.deps.hosts.get(host.hostId))
        runtime.candidate = undefined;
      runtime.phase = phase;
      runtime.reason = reason;
      ctx.broadcastPhase(host.hostId, phase, reason);
      ctx.deps.notifyMain();
      // 已配对主机在非致命网络故障下后台自动退避重连，保持主机列表在线状态实时。
      if (phase === 'failed' && !runtime.candidate && ctx.shouldAutoRetry(reason)) {
        ctx.scheduleAutoRetry(host.hostId, runtime);
      }
    },
    onEvent: (method, subscriptionId, params) => {
      if (!current()) return;
      if (subscriptionId) runtime.revision++;
      ctx.broadcastEvent(host.hostId, method, subscriptionId, params);
    },
  });
  const runtime: LinkRuntime = {
    client,
    phase: 'idle',
    inFlight: 0,
    revision: 0,
    ...(invitationCode ? { candidate: host } : {}),
  };
  /** 仅在当前线路有更高优先级候选时定时尝试，安全失败后须由用户手动重连。 */
  function schedule() {
    if (runtime.probeTimer || runtime.blocked || !current() || runtime.client.transport === 'lan')
      return;
    runtime.probeTimer = setTimeout(() => {
      runtime.probeTimer = undefined;
      void upgrade()
        .catch(() => {})
        .finally(() => {
          if (runtime.phase === 'connected') schedule();
        });
    }, 120000);
    runtime.probeTimer.unref?.();
  }

  /** 保持原连接直到认证和只读附着都完成。其间有事件、操作或路由变动时放弃候选。 */
  async function upgrade() {
    if (!current() || runtime.inFlight || runtime.external || runtime.probing || runtime.blocked)
      return;
    const saved = ctx.deps.hosts.get(host.hostId);
    if (!saved) return;
    const { lan, tailscale, revision } = saved.routes;
    const target = { revision, lan, ...(client.transport === 'relay' ? { tailscale } : {}) };
    const url = target.lan?.url ?? target.tailscale?.url;
    if (!url || client.transport === 'lan') return;
    const candidate = createOutboundLink({ ...saved, url, routes: target }, undefined, ctx);
    runtime.probing = candidate.client;
    const before = runtime.revision;
    try {
      await candidate.client.connect();
      if (!current() || runtime.probing !== candidate.client) return;
      const state = candidate.client.state;
      if (state.phase !== 'connected') {
        if (!ctx.shouldAutoRetry(state.reason)) {
          runtime.blocked = true;
          ctx.deps.audit('remote.security_abort', { hostDigest: host.hostId, status: 'blocked' });
        }
        return;
      }
      const attached = runtime.attached;
      let prewarmSubId: string | undefined;
      if (attached) {
        const { workspaceId, conversationId, sessionEpoch } = attached;
        const snapshot = (await candidate.client.request('session.attach', {
          workspaceId,
          conversationId,
        })) as {
          subscriptionId?: string;
          sessionEpoch: number;
          conversationId: string;
          workspaceId: string;
        };
        prewarmSubId = snapshot.subscriptionId;
        if (
          snapshot.conversationId !== conversationId ||
          snapshot.workspaceId !== workspaceId ||
          snapshot.sessionEpoch !== sessionEpoch
        ) {
          if (prewarmSubId) {
            void candidate.client
              .request('session.detach', { subscriptionId: prewarmSubId })
              .catch(() => {});
          }
          return;
        }
      } else await candidate.client.request('workspace.list', {});
      if (
        !current() ||
        runtime.inFlight ||
        runtime.revision !== before ||
        runtime.phase !== 'connected' ||
        runtime.probing !== candidate.client ||
        candidate.client.state.phase !== 'connected' ||
        ctx.deps.hosts.get(host.hostId)?.routes.revision !== revision
      ) {
        if (prewarmSubId) {
          void candidate.client
            .request('session.detach', { subscriptionId: prewarmSubId })
            .catch(() => {});
        }
        return;
      }
      if (candidate.pendingRoutes) {
        const routes = candidate.pendingRoutes;
        const active = candidate.client.transport === 'lan' ? 'lan' : 'tailscale';
        if (
          !ctx.deps.hosts.updateRoutes(host.hostId, routes) ||
          routes[active]?.url !== target[active]?.url
        ) {
          if (prewarmSubId) {
            void candidate.client
              .request('session.detach', { subscriptionId: prewarmSubId })
              .catch(() => {});
          }
          return;
        }
        candidate.pendingRoutes = undefined;
      }
      // 预热验证通过后释放临时订阅并继承活跃会话挂载元数据，避免泄露目标主机 remoteSessions 配额。
      if (prewarmSubId) {
        void candidate.client
          .request('session.detach', { subscriptionId: prewarmSubId })
          .catch(() => {});
      }
      if (attached) candidate.attached = attached;
      candidate.phase = 'connected';
      ctx.links.set(host.hostId, candidate);
      for (const session of ctx.sessionsOfHost(host.hostId)) session.subscriptions.clear();
      client.close();
      ctx.broadcastPhase(host.hostId, 'connected');
      ctx.deps.notifyMain();
      ctx.deps.audit('remote.route_switch', {
        hostDigest: host.hostId,
        transport: candidate.client.transport ?? 'direct',
        status: 'connected',
      });
      candidate.reschedule?.();
    } finally {
      runtime.probing = undefined;
      if (ctx.links.get(host.hostId) !== candidate) candidate.client.close();
    }
  }
  runtime.reschedule = schedule;
  return runtime;
}

/** 窗口关闭、链路失效或退出时同时撤下候选，避免后台探测延长连接寿命。 */
export function stopProbe(runtime: LinkRuntime): void {
  if (runtime.probeTimer) clearTimeout(runtime.probeTimer);
  runtime.probeTimer = undefined;
  runtime.probing?.close();
  runtime.probing = undefined;
}
