import { randomUUID } from 'node:crypto';
import { RecordParser, type SecureChannel } from '@kiturone/kapibala-protocol/noise';
import { REMOTE_EVENTS, RemotePeer, type RemoteWire } from '@kiturone/kapibala-protocol/remote';
import type { RemoteConnectionBind, RemoteTransport } from '../../shared/remote-contracts.js';
import { privateIpv4Addresses } from './addresses.js';
import type { PairedDevice } from './grants.js';
import type { createStream } from './inbound-stream.js';
import type { RemoteAccessDeps } from './service.js';
import type { WebSocketLike, WebSocketServerHandle } from './websocket.js';
/** 密文形成前检查真实发送窗口。暂停期间只记水位，低水位时发送一次追赶通知，不缓存正文。 */
export function createTimelineDelivery(
  peer: Pick<RemotePeer, 'emit' | 'canAccept' | 'bufferedBytes' | 'onDrain'>,
) {
  const paused = new Map<string, { sessionId: string; epoch: number; latestSeq: number }>();
  let timer: ReturnType<typeof setInterval> | undefined;
  function clear(id: string) {
    paused.delete(id);
    if (!paused.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }
  function drain() {
    for (const [id, mark] of paused) {
      if (peer.bufferedBytes() > 256 * 1024 || !peer.canAccept(1024)) return;
      clear(id);
      peer.emit(REMOTE_EVENTS.timelineResyncRequired, id, null, mark);
    }
  }
  const off = peer.onDrain(drain);
  return {
    send(method: string, id: string, data: Record<string, unknown>) {
      const seq = typeof data.seq === 'number' ? data.seq : null;
      if (
        method === REMOTE_EVENTS.timelineDelta &&
        seq !== null &&
        typeof data.sessionId === 'string' &&
        typeof data.epoch === 'number'
      ) {
        if (paused.has(id) || !peer.canAccept(Buffer.byteLength(JSON.stringify(data)) + 512)) {
          paused.set(id, { sessionId: data.sessionId, epoch: data.epoch, latestSeq: seq });
          if (!timer) {
            timer = setInterval(drain, 200);
            timer.unref?.();
          }
          return;
        }
      } else clear(id);
      peer.emit(method, id, seq, data);
    },
    clear,
    close() {
      off();
      if (timer) clearInterval(timer);
      paused.clear();
    },
  };
}

/** 一条已授权连接的主进程侧状态。 */
export interface HostedConnection {
  readonly connectionId: string;
  readonly deviceKey: string;
  readonly deviceName: string;
  readonly peer: RemotePeer;
  readonly timeline: ReturnType<typeof createTimelineDelivery>;
  readonly socket: WebSocketLike;
  readonly grantGeneration: number;
}

/** 授权完成后建立协议驱动：bind 交给 agent-host，请求与事件双向转发。 */
export async function serveAuthorized(
  ctx: {
    deps: Omit<RemoteAccessDeps, 'audit'>;
    connections: Map<string, HostedConnection>;
    relayActive: () => boolean;
    notifyStatus: () => void;
    server?: WebSocketServerHandle;
    lanServer?: WebSocketServerHandle;
    audit: RemoteAccessDeps['audit'];
  },
  socket: WebSocketLike,
  channel: SecureChannel,
  device: PairedDevice,
  deviceName: string,
  stream: ReturnType<typeof createStream>,
  transport: RemoteTransport,
): Promise<void> {
  const connectionId = randomUUID();
  const bind: RemoteConnectionBind = {
    kind: 'bind',
    connectionId,
    deviceKey: device.deviceKey,
    deviceName: deviceName || device.deviceName,
    transport,
  };
  const bound = await ctx.deps.link.call(bind).catch(() => undefined);
  if (!bound || (bound as { status?: string }).status !== 'authorized') {
    socket.close('REMOTE_UNAUTHORIZED');
    return;
  }
  if (
    stream.closed ||
    !ctx.deps.grants.enabled ||
    ctx.deps.grants.device(device.deviceKey)?.generation !== device.generation
  ) {
    void ctx.deps.link.call({ kind: 'unbind', connectionId, reason: 'FORBIDDEN' }).catch(() => {});
    socket.close('FORBIDDEN');
    return;
  }
  const parser = new RecordParser(channel.maxRecordPlaintext);
  let deliver: ((ciphertext: Uint8Array) => void) | undefined;
  const wire: RemoteWire = {
    send: (frame) => socket.send(frame),
    bufferedBytes: () => socket.bufferedBytes?.() ?? 0,
    canAccept: (bytes) => socket.canAccept?.(bytes) ?? true,
    onDrain: (fn) => socket.onDrain?.(fn) ?? (() => {}),
    onRecord: (listener) => {
      deliver = listener;
      return () => {
        deliver = undefined;
      };
    },
    close: (reason) => socket.close(reason),
  };
  const peer = new RemotePeer(
    channel,
    wire,
    {
      onRequest: async (method, params) => {
        const result = await ctx.deps.link.call({
          kind: 'call',
          requestId: randomUUID(),
          connectionId,
          method,
          params,
        });
        if (method === 'timeline.unsubscribe')
          timeline.clear((params as { subscriptionId: string }).subscriptionId);
        return result;
      },
      onClose: (reason) => {
        timeline.close();
        ctx.connections.delete(connectionId);
        void ctx.deps.link.call({ kind: 'unbind', connectionId, reason }).catch(() => {});
        ctx.notifyStatus();
      },
    },
    { requestTimeoutMs: 30_000, heartbeat: true },
  );
  const timeline = createTimelineDelivery(peer);
  ctx.connections.set(connectionId, {
    timeline,
    connectionId,
    deviceKey: device.deviceKey,
    deviceName,
    peer,
    socket,
    grantGeneration: device.generation,
  });
  ctx.notifyStatus();
  // 只在已绑定的直连加密通道中更新备用地址，不经过业务端口或中继控制帧。
  if (transport !== 'relay' && ctx.relayActive())
    peer.emit(REMOTE_EVENTS.relayRoute, null, null, ctx.deps.grants.relayRoute());
  // 在已认证且已绑定的通道发送全量快照，缺少某项即撤销。不能把回环地址作为远端候选。
  peer.emit(
    REMOTE_EVENTS.routesUpdated,
    null,
    null,
    currentRoutes({ ...ctx, relayActive: ctx.relayActive() }),
  );
  stream.handoff(
    (bytes) => {
      let records: Uint8Array[];
      try {
        records = parser.push(bytes);
      } catch {
        peer.close('RECORD_FRAME_INVALID');
        return;
      }
      for (const record of records) deliver?.(record);
    },
    (reason) => peer.close(reason),
  );
  const { audit } = ctx;
  audit('remote.connection_established', {
    status: 'connected',
    deviceDigest: device.deviceKey,
    transport: bind.transport,
  });
}

/** 只将本次仍在监听的私网地址与有效的加密端点写入完整快照，缺失项表示撤销。 */
export function currentRoutes(ctx: {
  relayActive: boolean;
  deps: { grants: Pick<RemoteAccessDeps['grants'], 'sharing' | 'routeRevision' | 'relayRoute'> };
  server?: WebSocketServerHandle;
  lanServer?: WebSocketServerHandle;
}) {
  const { tailnetUrl: tailscale, allowLanAlongsideTailnet } = ctx.deps.grants.sharing;
  const lan = tailscale && !allowLanAlongsideTailnet ? undefined : (ctx.lanServer ?? ctx.server);
  const relay = ctx.relayActive ? ctx.deps.grants.relayRoute() : null;
  const updatedAt = Date.now();
  return {
    revision: ctx.deps.grants.routeRevision,
    ...(lan && privateIpv4Addresses().includes(lan.host)
      ? { lan: { url: `ws://${lan.host}:${lan.port}/kapibala`, updatedAt } }
      : {}),
    ...(tailscale ? { tailscale: { url: tailscale, updatedAt } } : {}),
    ...(relay ? { relay: { url: relay.relayUrl, routeId: relay.relayRouteId, updatedAt } } : {}),
  };
}
