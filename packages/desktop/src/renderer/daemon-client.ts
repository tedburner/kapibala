import {
  ClientRuntime,
  type DaemonConnection,
  type DaemonTransport,
  NormalizedTransportError,
  type RouteTarget,
  type TransportErrorCode,
} from '@kiturone/kapibala-client';

/**
 * Main 经受控 preload 暴露给渲染层的连接准备句柄：
 * 渲染层只声明“准备建连”，由 Main 异步向 Daemon 取票并写入单槽内存，票据永不返回给页面脚本。
 */
export interface LocalConnectPreparer {
  prepareLocalConnect(): Promise<{ readonly url: string }>;
}

/**
 * 桌面本机回环 WS 传输适配器（实现共享 `DaemonTransport`）。
 *
 * 前置约束：严格遵循两步同步注票——先经 preload IPC 触发 Main 备票，再发起标准 `new WebSocket(url)`，
 *   由 Main `onBeforeSendHeaders` 同步原子注入 `Authorization: Bearer …`。
 */
export class LoopbackWsTransport implements DaemonTransport {
  constructor(private readonly preparer: LocalConnectPreparer) {}

  async connect(
    _target: RouteTarget,
    options: { readonly timeoutMs: number },
  ): Promise<DaemonConnection> {
    let url: string;
    let prepTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const prepared = await Promise.race([
        this.preparer.prepareLocalConnect(),
        new Promise<never>((_resolve, reject) => {
          prepTimer = setTimeout(
            () => reject(new NormalizedTransportError('dial_timeout')),
            options.timeoutMs,
          );
        }),
      ]);
      url = prepared.url;
    } catch (error) {
      if (error instanceof NormalizedTransportError) throw error;
      const msg = error instanceof Error ? error.message : '';
      if (msg.includes('FORBIDDEN')) throw error;
      if (msg.includes('TIMEOUT')) throw new NormalizedTransportError('dial_timeout');
      if (msg.includes('TICKET_REVOKED')) throw new NormalizedTransportError('transport_closed');
      throw new NormalizedTransportError('host_offline');
    } finally {
      if (prepTimer) clearTimeout(prepTimer);
    }
    return await new Promise<DaemonConnection>((resolve, reject) => {
      const ws = new WebSocket(url);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // 忽略关闭异常
        }
        reject(new NormalizedTransportError('dial_timeout'));
      }, options.timeoutMs);

      const pending = new Map<
        string,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
      >();
      const eventHandlers = new Set<
        (method: string, subscriptionId: string | null, seq: number | null, params: unknown) => void
      >();
      const closeHandlers = new Set<(code: TransportErrorCode) => void>();

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const conn: DaemonConnection = {
          route: { kind: 'local', url },
          request<T = unknown>(method: string, params: unknown): Promise<T> {
            if (ws.readyState !== WebSocket.OPEN) {
              return Promise.reject(new NormalizedTransportError('transport_closed'));
            }
            const id = crypto.randomUUID();
            return new Promise<T>((res, rej) => {
              pending.set(id, { resolve: res as (v: unknown) => void, reject: rej });
              try {
                ws.send(JSON.stringify({ id, method, params }));
              } catch {
                pending.delete(id);
                rej(new NormalizedTransportError('transport_closed'));
              }
            });
          },
          onEvent(listener) {
            eventHandlers.add(listener);
            return () => eventHandlers.delete(listener);
          },
          onClose(listener) {
            closeHandlers.add(listener);
            return () => closeHandlers.delete(listener);
          },
          close(reason?: string) {
            try {
              ws.close(1000, reason);
            } catch {
              // 幂等关闭
            }
          },
        };
        resolve(conn);
      };

      ws.onmessage = (event) => {
        if (typeof event.data !== 'string') return;
        let msg: {
          kind?: string;
          id?: string;
          ok?: boolean;
          result?: unknown;
          code?: string;
          method?: string;
          subscriptionId?: string | null;
          seq?: number | null;
          params?: unknown;
        };
        try {
          msg = JSON.parse(event.data) as typeof msg;
        } catch {
          return;
        }
        if (msg.kind === 'response' && typeof msg.id === 'string') {
          const entry = pending.get(msg.id);
          if (!entry) return;
          pending.delete(msg.id);
          if (msg.ok) entry.resolve(msg.result);
          else entry.reject(new Error(msg.code ?? 'REQUEST_FAILED'));
          return;
        }
        if (msg.kind === 'event' && typeof msg.method === 'string') {
          for (const h of [...eventHandlers]) {
            h(msg.method, msg.subscriptionId ?? null, msg.seq ?? null, msg.params);
          }
        }
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new NormalizedTransportError('network_unreachable'));
        }
      };

      ws.onclose = () => {
        clearTimeout(timer);
        for (const entry of pending.values()) {
          entry.reject(new NormalizedTransportError('transport_closed'));
        }
        pending.clear();
        if (!settled) {
          settled = true;
          reject(new NormalizedTransportError('transport_closed'));
          return;
        }
        for (const h of [...closeHandlers]) h('transport_closed');
      };
    });
  }
}

/** 创建桌面本机窗口使用的共享 `ClientRuntime` 实例。 */
export function createDesktopLocalRuntime(
  preparer: LocalConnectPreparer,
  localUrl: string,
): ClientRuntime {
  return new ClientRuntime({
    transport: new LoopbackWsTransport(preparer),
    routeConfig: { mode: 'local', localUrl },
    randomId: () => crypto.randomUUID(),
  });
}

/** 订阅时间线断连恢复事件：首次 live 不触发，仅在 resyncing/syncing 追赶回到 live 时执行一次恢复回调。 */
export function subscribeTimelineRecovery(
  runtime: ClientRuntime,
  scope: { sessionId: string; workspaceId: string },
  onRecovered: () => void,
): () => void {
  let live = false;
  let recovering = false;
  return runtime.subscribeTimeline(
    scope.sessionId,
    {
      onStateChange(view) {
        if (live && (view.status === 'resyncing' || view.status === 'syncing')) recovering = true;
        if (view.status !== 'live') return;
        live = true;
        if (recovering) {
          recovering = false;
          onRecovered();
        }
      },
    },
    { workspaceId: scope.workspaceId },
  );
}
