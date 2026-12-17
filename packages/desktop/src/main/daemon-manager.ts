import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { type IpcMainInvokeEvent, type UtilityProcess, ipcMain, utilityProcess } from 'electron';
import { APP_ORIGIN, type GatewayWindowRole, LOCAL_WS_PATH } from '../shared/daemon-protocol.js';
import { TicketSlotRegistry, getWindowNavGen } from './session-policy.js';
import { normalizeMainFrameUrl } from './url.js';

interface TicketWaiter {
  resolve(result: { readonly token: string; readonly expiresAt: number }): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Main 侧 Local Daemon 守护管理器。
 *
 * 前置约束：
 * - 通过 Electron 私有 `parentPort` 管理通道启动并通信，不经手任何业务正文；
 * - 两步同步注票的 Step 1 由本类向 Daemon 异步取票并写入 `ticketSlots` 单槽内存，
 *   严禁将票据返回给页面脚本。
 */
export class LocalDaemonManager {
  readonly ticketSlots = new TicketSlotRegistry();
  private child: UtilityProcess | null = null;
  private loopbackPort = 0;
  private instanceId = '';
  private readyPromise: Promise<void> | null = null;
  private readonly ticketWaiters = new Map<string, TicketWaiter>();

  constructor(
    private readonly entryFile: string,
    private readonly dataDir: string,
    private readonly devOrigin?: string,
  ) {}

  /** 构造并立即启动 Local Daemon 守护管理器。 */
  static boot(directory: string, userData: string, devUrl?: string): LocalDaemonManager {
    const manager = new LocalDaemonManager(
      path.join(directory, 'daemon.js'),
      userData,
      devUrl ? new URL(devUrl).origin : undefined,
    );
    void manager.start().catch(() => {});
    return manager;
  }

  /** 当前回环端点（如 `ws://127.0.0.1:43210`）；未就绪返回 `null`。 */
  loopbackEndpoint(): string | null {
    return this.loopbackPort > 0 ? `ws://127.0.0.1:${this.loopbackPort}` : null;
  }

  /** 启动独立 Local Daemon 进程并等待其回环网关就绪。 */
  start(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      const child = utilityProcess.fork(this.entryFile, [], {
        stdio: 'ignore',
        serviceName: 'Kapibala Local Daemon',
      });
      this.child = child;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('DAEMON_START_TIMEOUT'));
        }
      }, 15_000);

      child.on('message', (msg: Record<string, unknown>) => {
        if (msg.kind === 'daemon.booted') {
          child.postMessage({
            kind: 'daemon.start',
            dataDir: path.join(this.dataDir, 'daemon'),
            ...(this.devOrigin ? { devOrigin: this.devOrigin } : {}),
          });
          return;
        }
        if (msg.kind === 'daemon.ready') {
          this.loopbackPort = Number(msg.port ?? 0);
          this.instanceId = String(msg.instanceId ?? '');
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
          return;
        }
        if (msg.kind === 'daemon.error') {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(String(msg.code ?? 'DAEMON_START_FAILED')));
          }
          return;
        }
        if (msg.kind === 'ticket.issued' && typeof msg.reqId === 'string') {
          const waiter = this.ticketWaiters.get(msg.reqId);
          if (!waiter) return;
          this.ticketWaiters.delete(msg.reqId);
          clearTimeout(waiter.timer);
          if (
            msg.ok === true &&
            typeof msg.token === 'string' &&
            typeof msg.expiresAt === 'number'
          ) {
            waiter.resolve({ token: msg.token, expiresAt: msg.expiresAt });
          } else {
            waiter.reject(new Error(String(msg.code ?? 'TICKET_ISSUE_FAILED')));
          }
        }
      });

      child.once('exit', () => {
        this.child = null;
        this.loopbackPort = 0;
        for (const w of this.ticketWaiters.values()) {
          clearTimeout(w.timer);
          w.reject(new Error('DAEMON_EXITED'));
        }
        this.ticketWaiters.clear();
      });
    });
    return this.readyPromise;
  }

  /**
   * 两步同步注票 Step 1：向 Daemon 异步申请一次性 256-bit 票据并存入单槽内存，
   * 仅向调用窗口返回无敏感信息的回环 URL（`ws://127.0.0.1:<port>/local`）。
   */
  async prepareConnect(input: {
    readonly webContentsId: number;
    readonly navGen: number;
    readonly mainFrameUrl: string;
    readonly role: GatewayWindowRole;
    readonly allowedHostId?: string;
  }): Promise<{ readonly url: string }> {
    await this.start();
    const endpoint = this.loopbackEndpoint();
    if (!this.child || !endpoint) throw new Error('DAEMON_NOT_READY');

    const origin =
      this.devOrigin && input.mainFrameUrl.startsWith(this.devOrigin) ? this.devOrigin : APP_ORIGIN;

    const reqId = randomUUID();
    const issued = await new Promise<{ readonly token: string; readonly expiresAt: number }>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          this.ticketWaiters.delete(reqId);
          reject(new Error('TICKET_ISSUE_TIMEOUT'));
        }, 5_000);
        this.ticketWaiters.set(reqId, { resolve, reject, timer });
        this.child!.postMessage({
          kind: 'ticket.issue',
          reqId,
          windowId: input.webContentsId,
          navGen: input.navGen,
          role: input.role,
          ...(input.allowedHostId ? { allowedHostId: input.allowedHostId } : {}),
          origin,
        });
      },
    );

    this.ticketSlots.stage({
      token: issued.token,
      webContentsId: input.webContentsId,
      navGen: input.navGen,
      expectedMainFrameUrl: input.mainFrameUrl,
      loopbackEndpoint: endpoint,
      expiresAt: issued.expiresAt,
    });
    return { url: `${endpoint}${LOCAL_WS_PATH}` };
  }

  /** 撤销指定窗口在 Main 侧和 Daemon 侧的票据与活跃连接。 */
  revokeWindow(webContentsId: number): void {
    this.ticketSlots.revoke(webContentsId);
    this.child?.postMessage({ kind: 'window.revoke', windowId: webContentsId });
  }

  /** 注册受控的两步同步注票 IPC；仅放行调用方校验通过的主窗口主框架请求。 */
  registerPrepareIpc(isTrusted: (event: IpcMainInvokeEvent) => boolean): void {
    ipcMain.handle('kpbl:daemon.prepare-local-connect', (event) => {
      if (!isTrusted(event)) throw new Error('FORBIDDEN');
      return this.prepareConnect({
        webContentsId: event.sender.id,
        navGen: getWindowNavGen(event.sender.session, event.sender.id),
        mainFrameUrl: normalizeMainFrameUrl(event.senderFrame!.url),
        role: 'local',
      });
    });
  }

  /** 优雅停机并释放 Daemon 互斥锁。 */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // 忽略已退出
        }
        resolve();
      }, 3_000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.postMessage({ kind: 'daemon.shutdown' });
    });
  }
}

/** 判断控制通道关闭原因是否仅限于单窗口（刷新/崩溃/关窗），不应连坐拆毁常驻 Host 与远程连接。 */
export function isWindowOnlyCloseReason(reason: string): boolean {
  return reason === 'RENDERER_NAVIGATED' || reason === 'RENDERER_GONE' || reason === 'PEER_CLOSED';
}

/** 判断控制通道异常关闭后是否应自动重连仍存活的 Host。 */
export function shouldAutoReconnectControl(
  reason: string,
  quitting: boolean,
  blocked: boolean,
  hostAlive: boolean,
): boolean {
  return (
    !quitting &&
    !blocked &&
    hostAlive &&
    !['PEER_CLOSED', 'CONTROL_CLOSED', 'RENDERER_NAVIGATED', 'RENDERER_GONE'].includes(reason)
  );
}

/** 返回重连失败原生弹窗的双语标题与正文。 */
export function reconnectErrorCopy(locale: 'zh-CN' | 'en'): readonly [string, string] {
  return locale === 'en'
    ? [
        'Unable to Reconnect',
        'Check the previous Agent Host and any remaining tool processes, then try reconnecting again.',
      ]
    : ['无法重新连接', '请核查旧 Agent Host 和可能残留的工具进程，再尝试重新连接。'];
}
