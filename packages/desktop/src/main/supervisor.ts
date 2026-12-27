import {
  MessageChannelMain,
  type MessagePortMain,
  type UtilityProcess,
  utilityProcess,
} from 'electron';
import type { Notification } from '../shared/contracts.js';
import { RpcEndpoint } from '../shared/rpc.js';
import type { ControlIdentity } from '../shared/wire-peer.js';
import { executeBrowserRequest } from './browser/cdp-browser-manager.js';
import { withShutdownDeadline } from './deadline.js';
import type { HostGuard } from './guard.js';
import { appendMainFallbackLog, digestMainValue } from './main-logger.js';

type Waiter = {
  resolve(data: Record<string, unknown>): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};
/**
 * 退出清理的最长等待。超时后按「清理结果未知」处理：保留异常栅栏、
 * 提供保留记录退出，绝不把超时当成清理成功；迟到的真实退出仍会正常收口 guard。
 */
const SHUTDOWN_GRACE_MS = 30_000;
/**
 * Host 子进程冷启动握手的等待上限（spawn 后等 host.ready，控制连接建立后等 host.connected）。
 * utilityProcess 启动要解包 asar 并初始化工作区，这里给冷启动留足余量，并与 renderer 侧的
 * 就绪兜底取同一量级，避免「主进程先超时、renderer 还在等」的静默挂起。
 * 注意：Windows CI 安装副本 smoke 的稳定失败并非握手慢，而是 8.3 短名里的 ~ 被 pathToFileURL
 * 编码成 %7E、与 Chromium 帧 URL 的字面 ~ 不等，kpbl:ready 守卫静默拒绝（见 main/url.ts 的
 * normalizeUrl）；放宽超时不是该失败的修复，真正的失败由 host.unavailable 立即上报。
 */
const HOST_HANDSHAKE_TIMEOUT_MS = 60_000;
/** Main 只监督 Host 和转发安全 DTO；不读取模型配置、Provider 或原始会话历史。 */
export class HostSupervisor {
  private child?: UtilityProcess;
  private rpc?: RpcEndpoint;
  private readonly waiters = new Map<string, Waiter>();
  private exitPromise?: Promise<void>;
  private boot?: Promise<void>;
  private shutdownTask?: Promise<void>;
  private cleaned = false;
  private normalExit = false;
  private exited = false;
  private cleanupFailure?: (error: Error) => void;
  private control?: ControlIdentity;
  /** 远程专用端口的主进程端；由远程服务接管，失联与退出时随控制连接一起关闭。 */
  private remotePort?: MessagePortMain;
  constructor(
    private readonly guard: HostGuard,
    private readonly hostInstanceId: string,
    private readonly entry: string,
    private readonly homeDirectory: string,
    private readonly unavailable: () => void,
    private readonly bindDaemon: (child: UtilityProcess) => Promise<void>,
  ) {}

  /** guard 成功建立后才 fork；生产和开发都忽略原始 stdout/stderr，防止旁路泄漏。 */
  async start(): Promise<void> {
    this.guard.begin(this.hostInstanceId);
    const ready = this.wait('host.ready', HOST_HANDSHAKE_TIMEOUT_MS);
    this.child = utilityProcess.fork(this.entry, [], {
      stdio: 'ignore',
      serviceName: 'Kapibala Local Daemon',
    });
    appendMainFallbackLog(this.homeDirectory, {
      level: 'info',
      event: 'main.host_spawned',
      fields: {
        hostDigest: digestMainValue(this.hostInstanceId),
        ...(typeof this.child.pid === 'number' ? { pid: this.child.pid } : {}),
      },
    });
    this.child.on('message', (message: Record<string, unknown>) => {
      if (message?.kind === 'host.cleaned') {
        this.cleaned = true;
        this.child?.postMessage({ kind: 'exit' });
      }
      const key = `${message.kind === 'host.attachFailed' ? 'host.connected' : message.kind}${typeof message.controlEpoch === 'number' ? `:${message.controlEpoch}` : ''}`;
      const waiter = this.waiters.get(key);
      if (waiter) {
        this.waiters.delete(key);
        clearTimeout(waiter.timer);
        if (message.ok === false || message.kind === 'host.attachFailed')
          waiter.reject(new Error('SESSION_CLEANUP_FAILED'));
        else waiter.resolve(message);
      }
      if (message.kind === 'host.cleanupFailed') {
        this.cleaned = false;
        this.fault('HOST_CLEANUP_FAILED');
        this.cleanupFailure?.(new Error('SESSION_CLEANUP_FAILED'));
      }
    });
    this.exitPromise = new Promise<void>((resolve, reject) => {
      this.child!.once('exit', (code) => {
        this.exited = true;
        this.rpc?.peer.close('HOST_UNAVAILABLE');
        this.closeRemotePort();
        for (const waiter of this.waiters.values()) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error('HOST_UNAVAILABLE'));
        }
        this.waiters.clear();
        if (this.cleaned && code === 0) {
          appendMainFallbackLog(this.homeDirectory, {
            level: 'info',
            event: 'main.host_exited',
            fields: {
              exitCode: code,
              status: 'cleaned',
              hostDigest: digestMainValue(this.hostInstanceId),
            },
          });
          try {
            this.guard.complete({
              hostInstanceId: this.hostInstanceId,
              cleaned: true,
              exitCode: code,
            });
            this.normalExit = true;
            resolve();
          } catch {
            this.fault('HOST_CLEANUP_FAILED');
            reject(new Error('SESSION_CLEANUP_FAILED'));
          }
        } else {
          appendMainFallbackLog(this.homeDirectory, {
            level: 'error',
            event: 'main.host_crashed',
            fields: {
              ...(typeof code === 'number' ? { exitCode: code } : {}),
              status: 'crashed',
              hostDigest: digestMainValue(this.hostInstanceId),
            },
          });
          this.fault('HOST_EXITED', code);
          reject(new Error('HOST_UNAVAILABLE'));
        }
      });
    });
    void this.exitPromise.catch(() => {});
    this.boot = Promise.all([ready, this.bindDaemon(this.child)]).then(() => {});
    await this.boot;
  }
  /**
   * 每个 Renderer 控制代次独立建端口，旧连接清理完成后调用方才可重新连接。
   * 同一次 attach 按固定顺序向 Host 交付两个端口：本地控制端口与远程专用端口；两者共用同一个 Host 实例与服务代际。
   * 失败边界：握手失败时两个端口一并关闭，远程端口不留给调用方。
   */
  async attach(
    controlEpoch: number,
    onEvent: (event: Notification) => Promise<void>,
  ): Promise<{ rpc: RpcEndpoint; remotePort: MessagePortMain }> {
    if (!this.child || this.cleaned || this.exited) throw new Error('HOST_UNAVAILABLE');
    const { port1, port2 } = new MessageChannelMain();
    const { port1: remoteMain, port2: remoteHost } = new MessageChannelMain();
    this.control = { hostInstanceId: this.hostInstanceId, controlEpoch };
    const rpc = new RpcEndpoint(
      this.control,
      (frame) => port1.postMessage(frame),
      onEvent,
      executeBrowserRequest,
      (reason) => {
        port1.close();
        if (
          this.control?.controlEpoch === controlEpoch &&
          !this.shutdownTask &&
          !this.cleaned &&
          !this.exited
        ) {
          appendMainFallbackLog(this.homeDirectory, {
            level: 'error',
            event: 'main.host_control_fault',
            fields: {
              epoch: controlEpoch,
              reason,
              status: 'fault',
              pendingDataBytes: rpc.peer.pendingBytes('data'),
              pendingControlBytes: rpc.peer.pendingBytes('control'),
              hostDigest: digestMainValue(this.hostInstanceId),
            },
          });
          this.fault(reason);
        }
      },
    );
    this.rpc = rpc;
    this.remotePort = remoteMain;
    port1.on('message', (event) => {
      void rpc.peer.receive(event.data);
    });
    port1.on('close', () => rpc.peer.close());
    port1.start();
    const connected = this.wait(`host.connected:${controlEpoch}`, HOST_HANDSHAKE_TIMEOUT_MS);
    // 端口顺序是 Host 入口的隐式契约：先本地控制端口，后远程专用端口。
    this.child.postMessage({ kind: 'attach', ...this.control, homeDirectory: this.homeDirectory }, [
      port2,
      remoteHost,
    ]);
    try {
      await connected;
      return { rpc, remotePort: remoteMain };
    } catch (error) {
      if (this.control?.controlEpoch === controlEpoch) this.control = undefined;
      if (this.rpc === rpc) this.rpc = undefined;
      this.remotePort = undefined;
      rpc.peer.close('HOST_UNAVAILABLE', false);
      port1.close();
      remoteMain.close();
      throw error;
    }
  }
  /** 失联清理不以端口关闭冒充完成；失败后不再创建第二个控制连接。 */
  async detach(): Promise<void> {
    if (!this.child || !this.control) return;
    const epoch = this.control.controlEpoch;
    this.control = undefined;
    const detached = this.wait(`host.detached:${epoch}`, 30_000);
    try {
      this.child.postMessage({ kind: 'detach', controlEpoch: epoch });
      await detached;
    } finally {
      this.rpc?.peer.close();
      this.rpc = undefined;
      this.closeRemotePort();
    }
  }
  /** 远程端口只关闭主进程一端；对端的关闭帧与清理由 Host 侧远程端点自行收口。 */
  closeRemotePort(): void {
    const port = this.remotePort;
    this.remotePort = undefined;
    port?.close();
  }
  /** 退出和重连共享在途清理，只有 Host 确认清理且正常退出才兑现成功。 */
  shutdown(): Promise<void> {
    if (this.normalExit) return Promise.resolve();
    this.shutdownTask ??= this.stopHost().finally(() => {
      this.shutdownTask = undefined;
    });
    return this.shutdownTask;
  }
  private async stopHost(): Promise<void> {
    if (!this.child) throw new Error('HOST_UNAVAILABLE');
    const failure = new Promise<never>((_resolve, reject) => {
      this.cleanupFailure = reject;
    });
    try {
      // 新进程安装宿主消息处理器前可能已经收到退出请求；若 boot 已失败，直接终止滞留子进程并等待退出。
      const shutdown = this.boot!.then(
        () => {
          if (!this.exited) this.child!.postMessage({ kind: 'shutdown' });
          return this.exitPromise!;
        },
        () => {
          if (!this.exited) this.child!.kill();
          return this.exitPromise!;
        },
      );
      await withShutdownDeadline(Promise.race([shutdown, failure]), SHUTDOWN_GRACE_MS);
    } finally {
      this.cleanupFailure = undefined;
    }
  }
  /** 当前 Main 观察到旧 Host 真实退出后才允许人工恢复，不能仅看清理请求。 */
  hasExited(): boolean {
    return this.exited;
  }
  private fault(reason: string, exitCode?: number): void {
    this.guard.recordFault(this.hostInstanceId, reason, exitCode);
    this.unavailable();
  }
  private wait(key: string, timeout: number): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(key);
        reject(new Error('HOST_UNAVAILABLE'));
      }, timeout);
      this.waiters.set(key, { resolve, reject, timer });
    });
  }
}
