import type {
  RemoteLinkPhase,
  RemoteWindowBinding,
  RemoteWindowMessage,
  RemoteWindowMethod,
} from '../../shared/remote-window.js';

/**
 * 远程窗口拿到的桥接面。
 * 前置约束：只有远程窗口的专用 preload 会注入它；主窗口里 `window.kpblRemote` 恒为 `undefined`，
 *   因此本文件的代码在两条渲染路径上可以安全共存而不互相暴露能力。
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

/** 读取远程窗口桥接；未注入时返回 `undefined`，由调用方渲染降级提示而不是抛错。 */
export function remoteWindowBridge(): RemoteWindowBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.kpblRemote;
}
