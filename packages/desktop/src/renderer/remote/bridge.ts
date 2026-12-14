import type { DesktopAPI } from '../../shared/contracts.js';
import type {
  RemoteLinkPhase,
  RemoteWindowBinding,
  RemoteWindowMessage,
  RemoteWindowMethod,
} from '../../shared/remote-window.js';

/**
 * 远程视图拿到的桥接面（独立远程窗口与主窗口内嵌切换共用同一契约）。
 * 前置约束：全部调用经主进程专用 MessagePort 转发并二次校验白名单，渲染层不接触密钥或套接字。
 */
export interface RemoteWindowBridge {
  binding(): Promise<RemoteWindowBinding>;
  call(method: RemoteWindowMethod, params: unknown): Promise<unknown>;
  reconnect(): void;
  onEvent(listener: (message: RemoteWindowMessage) => void): () => void;
  onPhase(listener: (phase: RemoteLinkPhase, reason?: string) => void): () => void;
  close(): void;
}

declare global {
  interface Window {
    kpblRemote?: RemoteWindowBridge;
  }
}

/** 读取独立远程窗口桥接；未注入时返回 `undefined`，由调用方渲染降级提示而不是抛错。 */
export function remoteWindowBridge(): RemoteWindowBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.kpblRemote;
}

/**
 * 构造主窗口内嵌远端主机桥接：复用主进程交付的专用 MessagePort，切回本机时仅释放端口不关闭后台连接。
 */
export function createEmbeddedRemoteBridge(hostId: string): RemoteWindowBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  const remote = (window.kapibala as DesktopAPI | undefined)?.remote;
  if (
    !remote?.attachHost ||
    !remote.detachHost ||
    !remote.callHost ||
    !remote.reconnectHost ||
    !remote.onHostEvent ||
    !remote.onHostPhase
  ) {
    return undefined;
  }
  const { attachHost, detachHost, callHost, reconnectHost, onHostEvent, onHostPhase } = remote;
  return {
    binding: () => attachHost(hostId),
    call: (method, params) => callHost(method, params),
    reconnect: () => reconnectHost(),
    onEvent: (listener) => onHostEvent(listener),
    onPhase: (listener) => onHostPhase(listener),
    close: () => {
      void detachHost().catch(() => {});
    },
  };
}
