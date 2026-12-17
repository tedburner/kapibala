/**
 * Local Daemon 与 Electron Main 共享的轻量契约与权限分类表。
 *
 * 前置约束：零 Node/Electron 依赖，供 `main/`、`daemon/`、`preload/` 与 `renderer/` 共同导入。
 */

/** 打包态应用独占的标准自定义协议（替代会产生 `null` Origin 的 `file://`）。 */
export const APP_SCHEME = 'kapibala-app';
export const APP_ORIGIN = `${APP_SCHEME}://renderer`;
export const LOCAL_WS_PATH = '/local';

/** 窗口在 Local Daemon 回环网关上的授权角色。 */
export type GatewayWindowRole = 'local' | 'remote';

/**
 * 本机角色专属控制面方法：仅 `role === 'local'` 窗口可调用，远程角色或远程入站一律返回 `FORBIDDEN`。
 */
export const LOCAL_ONLY_METHODS: ReadonlySet<string> = new Set([
  'remote.getStatus',
  'remote.setSharing',
  'remote.issueInvitation',
  'remote.confirmPairing',
  'remote.rejectPairing',
  'remote.revokeDevice',
  'remote.listHosts',
  'remote.removeHost',
  'workspace.add',
  'workspace.remove',
  'workspace.setTrusted',
  'settings.get',
  'settings.update',
  'cron.list',
  'cron.upsert',
  'cron.remove',
  'pathTicket.consume',
]);

/**
 * 远程窗口在访问端 Daemon 上唯一允许使用的受限代理方法前缀。
 * 设计取舍：远程窗口只能通过绑定目标 `hostId` 的受限句柄与远端主机交互，无法申请本机路径票据或任意网络拨号。
 */
export const REMOTE_WINDOW_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  'remoteProxy.request',
  'remoteProxy.subscribe',
  'remoteProxy.unsubscribe',
  'remoteProxy.status',
]);

/**
 * Daemon → Main 轻量摘要事件：用于在退托盘状态下驱动托盘菜单、系统原生通知与点击拉起主窗口，
 * 严禁携带会话正文、密钥、路径或完整邀请 URL。
 */
export interface DaemonTraySummary {
  readonly instanceId: string;
  readonly sharingEnabled: boolean;
  readonly activeAutomations: number;
  readonly activeRuns: number;
  readonly pendingApprovals: number;
  readonly pendingPairings: number;
  readonly latestApprovalSessionId?: string;
  readonly latestAlertCode?: string;
}

/** 判断在关主窗口时是否必须退至托盘以保持后台服务。 */
export function shouldHideToTray(summary: DaemonTraySummary, otherWindowsOpen: boolean): boolean {
  return (
    otherWindowsOpen ||
    summary.sharingEnabled ||
    summary.activeAutomations > 0 ||
    summary.activeRuns > 0 ||
    summary.pendingApprovals > 0 ||
    summary.pendingPairings > 0
  );
}
