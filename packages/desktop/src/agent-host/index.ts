import { detectShell } from '@kiturone/kapibala';
import { RpcEndpoint, safeError } from '../shared/rpc.js';
import type { ControlIdentity } from '../shared/wire-peer.js';
import { DesktopHost } from './desktop-host.js';
import type { RemoteHostEndpoint, RemotePortTransport } from './remote/host-endpoint.js';

const parent = process.parentPort;
if (!parent) throw new Error('Utility Host requires Electron parent port');
const forwarded = process.env.KPBL_EXTERNAL_FORWARDED_ENV;
// biome-ignore lint/performance/noDelete: process.env 赋值 undefined 会写入字面字符串。
delete process.env.KPBL_EXTERNAL_FORWARDED_ENV;
const externalHostEnv: NodeJS.ProcessEnv = { ...process.env };
if (forwarded) {
  try {
    const entries: unknown = JSON.parse(forwarded);
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
          Object.defineProperty(externalHostEnv, entry[0], {
            value: entry[1],
            enumerable: true,
            configurable: true,
          });
        }
      }
    }
  } catch {
    // 损坏载荷忽略，代理探测仍会报告缺失的凭据。
  }
}
let current:
  | {
      epoch: number;
      service: DesktopHost;
      rpc: RpcEndpoint;
      remote?: RemoteHostEndpoint;
      cleanup?: Promise<void>;
    }
  | undefined;
let cleaned = false;

async function cleanup(epoch = current?.epoch): Promise<void> {
  const control = current;
  if (control?.epoch !== epoch) return;
  if (!control) return;
  control.cleanup ??= control.service.disconnect().catch((error) => {
    // 失败保留资源所有者，显式退出可重试尚未完成的清理步骤。
    control.cleanup = undefined;
    throw error;
  });
  await control.cleanup;
  control.rpc.peer.close();
  if (current === control) current = undefined;
}
/** Main 交付的一次 attach：身份与服务代际齐备才视为合法消息。 */
interface AttachMessage {
  kind: 'attach';
  hostInstanceId: string;
  controlEpoch: number;
  homeDirectory: string;
}
function isAttachMessage(data: unknown): data is AttachMessage {
  if (typeof data !== 'object' || data === null) return false;
  const message = data as Partial<AttachMessage>;
  return (
    message.kind === 'attach' &&
    typeof message.hostInstanceId === 'string' &&
    Number.isSafeInteger(message.controlEpoch) &&
    typeof message.homeDirectory === 'string'
  );
}
/**
 * 仅在守护进程取得单写锁后装配宿主。退出顺序保持会话清理、时间线刷盘、释放发现锁。
 */
export function installHost(
  timeline: import('../daemon/timeline/source.js').TimelineSource | undefined,
  stop: () => Promise<void>,
  observability?: import('@kiturone/kapibala-host/host').HostObservabilityHub,
  onServiceReady?: (service: DesktopHost | null) => void,
): void {
  parent!.on('message', (event) => {
    const data = event.data as {
      kind?: string;
      hostInstanceId?: string;
      controlEpoch?: number;
      homeDirectory?: string;
    };
    if (data?.kind === 'attach') {
      // 端口顺序是 Main 侧 attach 的隐式契约：先本地控制端口，后远程专用端口。
      // 形状或端口数量不符、已有存活实例都必须显式拒绝：静默忽略会让 Main 干等到握手超时才报告不可用。
      const shaped = isAttachMessage(data);
      if (!shaped || event.ports.length !== 2 || current || cleaned) {
        if (shaped)
          parent!.postMessage({ kind: 'host.attachFailed', controlEpoch: data.controlEpoch });
        for (const extra of event.ports) extra.close();
        return;
      }
      const port = event.ports[0];
      const remotePort = event.ports[1];
      const identity: ControlIdentity = {
        hostInstanceId: data.hostInstanceId,
        controlEpoch: data.controlEpoch,
      };
      try {
        const service = new DesktopHost(
          data.homeDirectory,
          (notification, lane) => rpc.sendEvent(notification, lane),
          undefined,
          externalHostEnv,
          timeline,
          observability,
        );
        onServiceReady?.(service);
        const rpc: RpcEndpoint = new RpcEndpoint(
          identity,
          (frame) => port.postMessage(frame),
          () => {},
          (method, params, selection) => service.dispatch(method, params, selection),
          () => {
            port.close();
            void cleanup(identity.controlEpoch).then(
              () =>
                parent!.postMessage({
                  kind: 'host.detached',
                  controlEpoch: identity.controlEpoch,
                  ok: true,
                }),
              () =>
                parent!.postMessage({
                  kind: 'host.detached',
                  controlEpoch: identity.controlEpoch,
                  ok: false,
                }),
            );
          },
          true,
        );
        // 远程端点复用同一个 DesktopHost：远程端口失联只关闭共享入口，不触发本地控制连接的清理。
        const remote = service.createRemoteEndpoint(identity, {
          onClosed: (reason) => {
            if (current?.remote !== remote) return;
            parent!.postMessage({
              kind: 'host.remoteDetached',
              controlEpoch: identity.controlEpoch,
              reason,
            });
          },
          // 远程端点自己维护连接与授权对照表，入口不再复制一份；授权快照由主进程单独通道推送。
          onGrants: () => {},
          onUnbound: () => {},
        });
        const remoteTransport: RemotePortTransport = {
          post: (frame) => remotePort.postMessage(frame),
          listen: (receive) => {
            remotePort.on('message', (message: { data: unknown }) => receive(message.data));
            remotePort.start();
          },
          close: () => remotePort.close(),
        };
        service.browser.execute = (p) => rpc.call('browser.execute', p);
        current = { epoch: identity.controlEpoch, service, rpc, remote };
        remote.attach(remoteTransport);
        remotePort.on('close', () => remote.detach('REMOTE_PORT_CLOSED'));
        port.on('message', (message) => {
          void rpc.peer.receive(message.data);
        });
        port.on('close', () => rpc.peer.close());
        port.start();
        parent!.postMessage({ kind: 'host.connected', controlEpoch: identity.controlEpoch });
        // 连接就绪后空闲预热一次默认解释器探针缓存，使首屏用户输完问题按 Enter 新建会话时零阻塞命中缓存。
        const homeDir = data.homeDirectory;
        setTimeout(() => {
          if (!current || cleaned) return;
          try {
            detectShell({ cwd: homeDir });
          } catch {
            /* 无可用解释器时保持原降级语义，不阻断宿主空闲态。 */
          }
        }, 250).unref();
      } catch {
        port.close();
        remotePort.close();
        current = undefined;
        parent!.postMessage({ kind: 'host.attachFailed', controlEpoch: identity.controlEpoch });
      }
    } else if (data?.kind === 'detach') {
      void cleanup(data.controlEpoch).then(
        () =>
          parent!.postMessage({ kind: 'host.detached', controlEpoch: data.controlEpoch, ok: true }),
        () =>
          parent!.postMessage({
            kind: 'host.detached',
            controlEpoch: data.controlEpoch,
            ok: false,
          }),
      );
    } else if (data?.kind === 'shutdown') {
      void cleanup()
        .then(stop)
        .then(
          () => {
            cleaned = true;
            parent!.postMessage({ kind: 'host.cleaned' });
          },
          (error) => parent!.postMessage({ kind: 'host.cleanupFailed', error: safeError(error) }),
        );
    } else if (data?.kind === 'exit' && cleaned) process.exit(0);
  });
  parent!.postMessage({ kind: 'host.ready' });
}
