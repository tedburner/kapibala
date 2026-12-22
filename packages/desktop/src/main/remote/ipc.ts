import { type IpcMainInvokeEvent, ipcMain } from 'electron';
import type { RemoteSharingPatch, RemoteStatus } from '../../shared/remote-contracts.js';
import type { RemoteHostList } from '../../shared/remote-window.js';
import type { RemoteHostStore } from './hosts.js';
import { parsePairingLink } from './pairing-link.js';
import { probeRelayHealth } from './relay-host.js';
import type { RemoteAccessService } from './service.js';
import type { RemoteWindowManager } from './windows.js';

/** 远程 IPC 的装配依赖；全部由入口以闭包提供，模块本身不持有全局窗口或配置。 */
export interface RemoteIpcDeps {
  /** 主窗口主框架来源校验；远程窗口不参与这套通道。 */
  readonly trusted: (event: IpcMainInvokeEvent | Electron.IpcMainEvent) => boolean;
  readonly normalizeUrl: (url: string) => string;
  readonly status: () => RemoteStatus & { addresses: string[] };
  readonly service: () => RemoteAccessService;
  readonly hosts: () => RemoteHostStore;
  readonly windows: () => RemoteWindowManager;
  readonly hostStatus: () => RemoteHostList;
  readonly sharingPatch: (patch: unknown) => RemoteSharingPatch;
}

/**
 * 登记远程访问的全部受信 IPC。
 *
 * 前置约束：
 * - 所有入口先校验来源为主窗口主框架，再校验参数形状；
 * - 邀请、批准、撤销与共享设置都是「本机用户显式操作」的入口，不提供批量或脚本化形态。
 *
 * 失败边界：参数非法抛 INVALID_REQUEST，来源不合法抛 FORBIDDEN，配对链接解析错误按固定码透出；
 *   任何失败都不会留下半关闭状态——管理器只在下发成功后推进页面可见的状态。
 *
 * 设计取舍：出站配对只发起握手并立即返回，人工确认的 120 秒等待通过阶段事件回报，
 *   这样设置页不会被一次 IPC 调用长期挂住，也不会在等待期间阻塞其它设置操作。
 */
export function registerRemoteIpc(deps: RemoteIpcDeps): void {
  const guard = (event: IpcMainInvokeEvent): void => {
    if (!deps.trusted(event)) throw new Error('FORBIDDEN');
  };

  // 在发出远程写请求前同步保存操作号。限定单个键和操作号，不开放路径、正文或通用存储接口。
  ipcMain.on('kpbl:remote.receipt', (event, host: unknown, key: unknown, operation: unknown) => {
    try {
      const id = requireHostId(host);
      if (!deps.trusted(event)) {
        const manager = deps.windows();
        if (
          manager.receiptHost(event.sender.id) !== id ||
          !event.senderFrame ||
          event.senderFrame !== event.sender.mainFrame ||
          deps.normalizeUrl(event.senderFrame.url) !== manager.expectedUrl(event.sender.id)
        )
          throw new Error('INVALID_REQUEST');
      }
      if (typeof key !== 'string' || key.length > 2048 || !key.startsWith('['))
        throw new Error('INVALID_REQUEST');
      const store = deps.hosts().receipts(id);
      if (operation === null) {
        store.delete(key);
        deps.windows().receiptAudit('cleared');
      } else if (operation !== undefined) {
        if (typeof operation !== 'string' || !/^[\w-]{1,200}$/.test(operation))
          throw new Error('INVALID_REQUEST');
        const previous = store.get(key);
        if (previous && previous !== operation) throw new Error('OPERATION_PENDING');
        store.set(key, operation);
        deps.windows().receiptAudit('stored');
      }
      event.returnValue = store.get(key) ?? '';
    } catch {
      event.returnValue = null;
    }
  });

  ipcMain.handle('kpbl:remote.status', (event) => {
    guard(event);
    return deps.status();
  });
  ipcMain.handle('kpbl:remote.enable', async (event) => {
    guard(event);
    await deps.service().enable();
    return deps.status();
  });
  ipcMain.handle('kpbl:remote.disable', async (event) => {
    guard(event);
    await deps.service().disable();
    return deps.status();
  });
  ipcMain.handle('kpbl:remote.invite', (event) => {
    guard(event);
    deps.service().issueInvitation();
    return deps.status();
  });
  ipcMain.handle('kpbl:remote.approve-pairing', (event, pairingId: unknown) => {
    guard(event);
    if (typeof pairingId !== 'string' || pairingId.length > 128) throw new Error('INVALID_REQUEST');
    deps.service().approvePairing(pairingId);
    return deps.status();
  });
  ipcMain.handle('kpbl:remote.deny-pairing', (event, pairingId: unknown) => {
    guard(event);
    if (typeof pairingId !== 'string' || pairingId.length > 128) throw new Error('INVALID_REQUEST');
    deps.service().denyPairing(pairingId);
    return deps.status();
  });
  ipcMain.handle('kpbl:remote.revoke', async (event, deviceKey: unknown) => {
    guard(event);
    if (typeof deviceKey !== 'string' || !/^[0-9a-f]{64}$/.test(deviceKey))
      throw new Error('INVALID_REQUEST');
    await deps.service().revoke(deviceKey);
    return deps.status();
  });
  ipcMain.handle('kpbl:remote.update-sharing', async (event, patch: unknown) => {
    guard(event);
    await deps.service().updateSharing(deps.sharingPatch(patch));
    return deps.status();
  });
  ipcMain.handle('kpbl:remote.probe-relay', async (event, url: unknown) => {
    guard(event);
    if (typeof url !== 'string' || url.length > 512) throw new Error('INVALID_REQUEST');
    return await probeRelayHealth(url);
  });

  // 出站访问端：配对、重连、移除与远程窗口。参数在这里完成形状校验，管理器不再接受任意透传。
  ipcMain.handle('kpbl:remote.hosts', (event) => {
    guard(event);
    return deps.hostStatus();
  });
  ipcMain.handle('kpbl:remote.pair-host', (event, link: unknown) => {
    guard(event);
    if (typeof link !== 'string' || link.length > 2_048) throw new Error('INVALID_REQUEST');
    const invitation = parsePairingLink(link);
    const manager = deps.windows();
    const host = deps.hosts().prepare({
      name: invitation.name,
      url: invitation.url,
      routes: invitation.routes,
      ...(invitation.relayUrl && invitation.relayRouteId
        ? { relayUrl: invitation.relayUrl, relayRouteId: invitation.relayRouteId }
        : {}),
      hostStaticKey: invitation.hostStaticKey,
    });
    manager.pair(host, invitation.code);
    return deps.hostStatus();
  });
  ipcMain.handle('kpbl:remote.connect-host', (event, hostId: unknown) => {
    guard(event);
    deps.windows().reconnect(requireHostId(hostId));
    return deps.hostStatus();
  });
  ipcMain.handle('kpbl:remote.forget-host', (event, hostId: unknown) => {
    guard(event);
    const id = requireHostId(hostId);
    deps.windows().forget(id);
    deps.hosts().remove(id);
    return deps.hostStatus();
  });
  ipcMain.handle('kpbl:remote.open-window', (event, hostId: unknown) => {
    guard(event);
    deps.windows().open(requireHostId(hostId));
    return deps.hostStatus();
  });
  ipcMain.handle('kpbl:remote.attach-host', (event, hostId: unknown) => {
    guard(event);
    return deps.windows().attachMain(event.sender, requireHostId(hostId));
  });
  ipcMain.handle('kpbl:remote.detach-host', (event) => {
    guard(event);
    deps.windows().detachMain(event.sender.id);
  });
  // 远程窗口只允许绑定自身：来源必须是已登记窗口的主框架，且发送帧与创建时的入口 URL 一致。
  ipcMain.handle('kpbl:remote.window-binding', (event) => {
    const manager = deps.windows();
    if (!manager.isRemoteWindow(event.sender.id)) throw new Error('FORBIDDEN');
    if (
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      deps.normalizeUrl(event.senderFrame.url) !== manager.expectedUrl(event.sender.id)
    )
      throw new Error('FORBIDDEN');
    return manager.bind(event.sender);
  });
}

/** 校验配对主机标识：只接受 64 位小写十六进制的主机公钥指纹。 */
function requireHostId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value))
    throw new Error('INVALID_REQUEST');
  return value;
}
