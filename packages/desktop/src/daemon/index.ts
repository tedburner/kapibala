import path from 'node:path';
import {
  REMOTE_METHODS,
  TimelineFetchParams,
  TimelineResumeParams,
  TimelineSubscribeParams,
  TimelineUnsubscribeParams,
} from '@kiturone/kapibala-protocol/remote';
import { APP_ORIGIN, type GatewayWindowRole } from '../shared/daemon-protocol.js';
import { DaemonAuditLogger } from './audit.js';
import { type DaemonLockHandle, acquireDaemonInstanceLock } from './instance-lock.js';
import { type LocalGatewaySession, LoopbackGateway } from './loopback-gateway.js';
import { DaemonTicketStore } from './ticket-store.js';
import { TimelineAuditLogger } from './timeline/audit.js';
import { type TimelineDeliveryPeer, TimelineSubscriptionHub } from './timeline/hub.js';
import { TimelineStore } from './timeline/store.js';

const parent = process.parentPort;
if (!parent) throw new Error('Local Daemon requires Electron parent management channel');

let lock: DaemonLockHandle | null = null;
let gateway: LoopbackGateway | null = null;
let tickets: DaemonTicketStore | null = null;
let store: TimelineStore | null = null;
let hub: TimelineSubscriptionHub | null = null;
const sessionPeers = new WeakMap<LocalGatewaySession, TimelineDeliveryPeer>();
const audit = new DaemonAuditLogger();
const timelineAudit = new TimelineAuditLogger();

function peerForSession(session: LocalGatewaySession): TimelineDeliveryPeer {
  let peer = sessionPeers.get(session);
  if (!peer) {
    const peerId = `local:${session.ticket.windowId}:${session.ticket.navGen}`;
    peer = {
      peerId,
      bufferedBytes: () => session.bufferedBytes(),
      canAccept: (bytes) => session.bufferedBytes() + bytes <= 512 * 1024,
      onDrain: () => () => {},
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
    return { unsubscribed: hub.unsubscribe(parsed.subscriptionId) };
  }
  if (method === REMOTE_METHODS.timelineFetch) {
    const parsed = TimelineFetchParams.parse(params);
    return store.fetch({
      subject: `local:${session.ticket.windowId}`,
      sessionId: parsed.sessionId,
      projectionId: parsed.projectionId ?? 'local:default',
      ...(parsed.epoch !== undefined ? { epoch: parsed.epoch } : {}),
      ...(parsed.afterSeq !== undefined ? { afterSeq: parsed.afterSeq } : {}),
      ...(parsed.pageToken ? { pageToken: parsed.pageToken } : {}),
      ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
    });
  }
  if (method === REMOTE_METHODS.timelineResume) {
    const parsed = TimelineResumeParams.parse(params);
    return hub.resume(parsed);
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
        });
        const port = await gateway.start();
        lock.writeDiscovery(port);
        audit.recordLifecycle('started', lock.instanceId);
        parent.postMessage({
          kind: 'daemon.ready',
          instanceId: lock.instanceId,
          port,
        });
      } catch (error) {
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

  if (msg.kind === 'daemon.shutdown') {
    void (async () => {
      if (lock) audit.recordLifecycle('stopping', lock.instanceId);
      hub?.close();
      await gateway?.stop();
      lock?.release();
      if (lock) audit.recordLifecycle('stopped', lock.instanceId);
      parent.postMessage({ kind: 'daemon.stopped' });
      process.exit(0);
    })();
  }
});

parent.postMessage({ kind: 'daemon.booted' });
