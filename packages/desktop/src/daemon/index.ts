import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { HostObservabilityHub } from '@kiturone/kapibala-host/host';
import {
  REMOTE_METHODS,
  TimelineFetchParams,
  TimelineHistoryParams,
  TimelineResumeParams,
  TimelineSubscribeParams,
  TimelineUnsubscribeParams,
} from '@kiturone/kapibala-protocol/remote';
import { installHost } from '../agent-host/index.js';
import { APP_ORIGIN, type GatewayWindowRole } from '../shared/daemon-protocol.js';
import { DaemonAuditLogger } from './audit.js';
import { type DaemonLockHandle, acquireDaemonInstanceLock } from './instance-lock.js';
import { type LocalGatewaySession, LoopbackGateway } from './loopback-gateway.js';
import { DaemonTicketStore } from './ticket-store.js';
import { TimelineAuditLogger } from './timeline/audit.js';
import { type TimelineDeliveryPeer, TimelineSubscriptionHub } from './timeline/hub.js';
import { TimelineSource } from './timeline/source.js';
import { TimelineStore } from './timeline/store.js';

const parent = process.parentPort;
if (!parent) throw new Error('Local Daemon requires Electron parent management channel');

let lock: DaemonLockHandle | null = null;
let gateway: LoopbackGateway | null = null;
let tickets: DaemonTicketStore | null = null;
let store: TimelineStore | null = null;
let hub: TimelineSubscriptionHub | null = null;
let activeDesktopHost: import('../agent-host/desktop-host.js').DesktopHost | null = null;
const sessionPeers = new WeakMap<LocalGatewaySession, TimelineDeliveryPeer>();

function peerForSession(session: LocalGatewaySession): TimelineDeliveryPeer {
  let peer = sessionPeers.get(session);
  if (!peer) {
    const peerId = `local:${session.ticket.windowId}:${session.ticket.navGen}:${randomUUID()}`;
    peer = {
      peerId,
      bufferedBytes: () => session.bufferedBytes(),
      canAccept: (bytes) => session.bufferedBytes() + bytes <= 512 * 1024,
      onDrain: (listener) => session.onDrain(listener),
      emit: (method, subscriptionId, seq, params) => {
        session.sendJson({ kind: 'event', method, subscriptionId, seq, params });
      },
    };
    sessionPeers.set(session, peer);
  }
  return peer;
}

async function handleGatewayRequest(
  session: LocalGatewaySession,
  method: string,
  params: unknown,
): Promise<unknown> {
  if (method === 'daemon.ping') {
    return {
      ok: true,
      instanceId: lock?.instanceId ?? '',
      role: session.ticket.role,
    };
  }
  if (session.ticket.role !== 'local') throw new Error('FORBIDDEN');
  if (!store || !hub) throw new Error('DAEMON_NOT_READY');

  if (method === REMOTE_METHODS.timelineSubscribe) {
    const parsed = TimelineSubscribeParams.parse(params);
    return hub.subscribe({
      sessionId: parsed.sessionId,
      subject: `local:${session.ticket.windowId}`,
      projectionId: 'local:default',
      mode: parsed.mode ?? 'live',
      peer: peerForSession(session),
    });
  }
  if (method === REMOTE_METHODS.timelineUnsubscribe) {
    const parsed = TimelineUnsubscribeParams.parse(params);
    hub.authorize(peerForSession(session), parsed.subscriptionId);
    return { unsubscribed: hub.unsubscribe(parsed.subscriptionId) };
  }
  if (method === REMOTE_METHODS.timelineFetch) {
    const parsed = TimelineFetchParams.parse(params);
    hub.authorize(
      peerForSession(session),
      parsed.subscriptionId,
      parsed.sessionId,
      parsed.projectionId,
    );
    return store.fetch({
      subject: parsed.subscriptionId,
      sessionId: parsed.sessionId,
      projectionId: parsed.projectionId ?? 'local:default',
      ...(parsed.epoch !== undefined ? { epoch: parsed.epoch } : {}),
      ...(parsed.afterSeq !== undefined ? { afterSeq: parsed.afterSeq } : {}),
      ...(parsed.pageToken ? { pageToken: parsed.pageToken } : {}),
      ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
    });
  }
  if (method === REMOTE_METHODS.timelineHistory) {
    const parsed = TimelineHistoryParams.parse(params);
    const subject = hub.historySubject(
      peerForSession(session),
      parsed.sessionId,
      parsed.projectionId,
    );
    return store.history({ ...parsed, subject });
  }
  if (method === REMOTE_METHODS.timelineResume) {
    const parsed = TimelineResumeParams.parse(params);
    hub.authorize(peerForSession(session), parsed.subscriptionId);
    return hub.resume(parsed);
  }
  // 本机角色直通 DesktopHost 业务网关，使 LoopbackGateway 具备承接全部本机 RPC 的统一入口。
  if (activeDesktopHost) {
    return await activeDesktopHost.dispatch(
      method as Parameters<typeof activeDesktopHost.dispatch>[0],
      params as never,
    );
  }
  throw new Error('UNSUPPORTED_METHOD');
}

parent.on('message', (event) => {
  const msg = event.data as Record<string, unknown> | undefined;
  if (!msg || typeof msg.kind !== 'string') return;

  if (msg.kind === 'daemon.start') {
    const dataDir = typeof msg.dataDir === 'string' ? msg.dataDir : '';
    const extraOrigin = typeof msg.devOrigin === 'string' ? msg.devOrigin : undefined;
    void (async () => {
      try {
        lock = acquireDaemonInstanceLock(dataDir);
        const logs = new HostObservabilityHub({ homeDir: String(msg.homeDir), process: 'daemon' });
        const logger = logs.forDomain('desktop.host', 'daemon');
        const audit = new DaemonAuditLogger(logger);
        const timelineAudit = new TimelineAuditLogger(logger);
        tickets = new DaemonTicketStore(lock.instanceId);
        store = new TimelineStore({ persistDir: path.join(dataDir, 'timeline') });
        hub = new TimelineSubscriptionHub(store, { audit: timelineAudit });
        const allowedOrigins = new Set<string>([APP_ORIGIN]);
        if (extraOrigin) allowedOrigins.add(extraOrigin);
        gateway = new LoopbackGateway({
          tickets,
          allowedOrigins,
          audit,
          onRequest: handleGatewayRequest,
          onClose: (conn) => {
            const peer = sessionPeers.get(conn);
            if (peer) hub?.disconnect(peer);
            sessionPeers.delete(conn);
          },
        });
        const port = await gateway.start();
        lock.writeDiscovery(port);
        audit.recordLifecycle('started', lock.instanceId);
        const source = new TimelineSource(store, hub, timelineAudit);
        installHost(
          source,
          async () => {
            activeDesktopHost = null;
            audit.recordLifecycle('stopping', lock!.instanceId);
            try {
              await source.close();
            } finally {
              try {
                hub?.close();
              } catch {
                // 忽略 hub 关闭异常，继续释放网关与实例锁
              }
              store?.close();
              try {
                await gateway?.stop();
              } finally {
                lock?.release();
                audit.recordLifecycle('stopped', lock!.instanceId);
              }
            }
          },
          logs,
          (svc) => {
            activeDesktopHost = svc;
          },
        );
        parent.postMessage({
          kind: 'daemon.ready',
          instanceId: lock.instanceId,
          port,
        });
      } catch (error) {
        // 启动任一步失败时回滚已占用的定时器、监听端口与实例锁，防止残留死锁。
        try {
          hub?.close();
        } catch {
          // 忽略回滚异常
        }
        try {
          await gateway?.stop();
        } catch {
          // 忽略回滚异常
        }
        try {
          lock?.release();
        } catch {
          // 忽略回滚异常
        }
        hub = null;
        gateway = null;
        lock = null;
        parent.postMessage({
          kind: 'daemon.error',
          code: error instanceof Error ? error.message : 'DAEMON_START_FAILED',
        });
      }
    })();
    return;
  }

  if (msg.kind === 'ticket.issue') {
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';
    if (!tickets) {
      parent.postMessage({ kind: 'ticket.issued', reqId, ok: false, code: 'DAEMON_NOT_READY' });
      return;
    }
    try {
      const issued = tickets.issueConnectionTicket({
        windowId: Number(msg.windowId),
        navGen: Number(msg.navGen),
        role: (msg.role === 'remote' ? 'remote' : 'local') as GatewayWindowRole,
        ...(typeof msg.allowedHostId === 'string' ? { allowedHostId: msg.allowedHostId } : {}),
        origin: String(msg.origin ?? APP_ORIGIN),
      });
      parent.postMessage({
        kind: 'ticket.issued',
        reqId,
        ok: true,
        token: issued.token,
        expiresAt: issued.expiresAt,
      });
    } catch (error) {
      parent.postMessage({
        kind: 'ticket.issued',
        reqId,
        ok: false,
        code: error instanceof Error ? error.message : 'TICKET_ISSUE_FAILED',
      });
    }
    return;
  }

  if (msg.kind === 'window.revoke') {
    gateway?.revokeWindow(
      Number(msg.windowId),
      typeof msg.maxNavGen === 'number' ? msg.maxNavGen : undefined,
    );
    return;
  }
});

parent.postMessage({ kind: 'daemon.booted' });
