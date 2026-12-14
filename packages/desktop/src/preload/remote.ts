import { contextBridge, ipcRenderer } from 'electron';
import type {
  RemoteLinkPhase,
  RemoteWindowBinding,
  RemoteWindowMessage,
  RemoteWindowPhase,
} from '../shared/remote-window.js';

/** 与主进程请求超时对齐：再留 5 秒余量，避免两层同时判超时导致原因码不一致。 */
const CALL_TIMEOUT_MS = 35_000;
/** 等待主进程交付专用端口的预算；超时后窗口只能显示「未连接」。 */
const PORT_TIMEOUT_MS = 15_000;

interface PendingCall {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingCall>();
const eventListeners = new Set<(message: RemoteWindowMessage) => void>();
const phaseListeners = new Set<(phase: RemoteLinkPhase, reason?: string) => void>();
const portWaiters: Array<(port: MessagePort) => void> = [];
let port: MessagePort | undefined;
let sequence = 0;

/** 等待主进程把专用端口交进来；端口到位后所有调用都走它。 */
function whenPort(): Promise<MessagePort> {
  if (port) return Promise.resolve(port);
  return new Promise<MessagePort>((resolve, reject) => {
    const timer = setTimeout(() => {
      const index = portWaiters.indexOf(waiter);
      if (index >= 0) portWaiters.splice(index, 1);
      reject(new Error('SERVICE_INVALIDATED'));
    }, PORT_TIMEOUT_MS);
    const waiter = (delivered: MessagePort): void => {
      clearTimeout(timer);
      resolve(delivered);
    };
    portWaiters.push(waiter);
  });
}

/** 处理主进程回送的三种消息：调用结果、主机事件与阶段变化。 */
function receive(raw: unknown): void {
  if (typeof raw !== 'object' || raw === null) return;
  const message = raw as RemoteWindowMessage;
  if (message.kind === 'reply') {
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    clearTimeout(waiting.timer);
    if ('error' in message) waiting.reject(new Error(message.error));
    else waiting.resolve(message.result);
    return;
  }
  if (message.kind === 'phase') {
    const phase = message as RemoteWindowPhase;
    for (const listener of phaseListeners) listener(phase.phase, phase.reason);
    return;
  }
  for (const listener of eventListeners) listener(message);
}

ipcRenderer.on('kpbl:remote.port', (event) => {
  const delivered = event.ports[0];
  if (!delivered) return;
  port?.close();
  port = delivered;
  delivered.onmessage = (message) => receive(message.data);
  delivered.start();
  for (const waiter of portWaiters.splice(0)) waiter(delivered);
});

/**
 * 发起一次远程业务调用。
 * 前置约束：方法名必须落在主进程白名单内；这里不做二次校验，避免两端白名单各写一份后漂移。
 * 失败边界：端口未交付或连接已失效都以 `SERVICE_INVALIDATED` 拒绝，调用方不需要区分是哪种断开。
 */
async function call(method: string, params: unknown): Promise<unknown> {
  const channel = await whenPort();
  return await new Promise<unknown>((resolve, reject) => {
    sequence += 1;
    const id = `${Date.now().toString(36)}-${sequence.toString(36)}`;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('HOST_UNAVAILABLE'));
    }, CALL_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    channel.postMessage({ kind: 'call', id, method, params });
  });
}

contextBridge.exposeInMainWorld('kpblRemote', {
  /** 读取本窗口绑定的主机信息；同时触发主进程交付专用端口。 */
  binding: async (): Promise<RemoteWindowBinding> =>
    (await ipcRenderer.invoke('kpbl:remote.window-binding')) as RemoteWindowBinding,
  call,
  /** 请求重新建立到主机的连接；阶段变化仍经 `onPhase` 回报。 */
  reconnect: (): void => {
    port?.postMessage({ kind: 'reconnect' });
  },
  /** 订阅主机事件；返回取消函数。 */
  onEvent(listener: (message: RemoteWindowMessage) => void): () => void {
    eventListeners.add(listener);
    return () => {
      eventListeners.delete(listener);
    };
  },
  /** 订阅连接阶段；返回取消函数。 */
  onPhase(listener: (phase: RemoteLinkPhase, reason?: string) => void): () => void {
    phaseListeners.add(listener);
    return () => {
      phaseListeners.delete(listener);
    };
  },
  /** 关闭窗口；主进程在 `closed` 时释放连接与订阅。 */
  close: (): void => {
    window.close();
  },
});
