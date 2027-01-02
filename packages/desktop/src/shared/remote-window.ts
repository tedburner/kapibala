import type {
  RemoteApproval,
  RemoteExternalApproval,
  RemoteExternalDelta,
  RemoteExternalSessionSummary,
  RemoteExternalSnapshot,
  RemoteHarnessEntry,
  RemoteMessage,
  RemoteNotice,
  RemoteRunReceipt,
  RemoteSnapshot,
} from '@kiturone/kapibala-protocol/remote';
import type { ResolvedDesktopLocale } from './i18n/index.js';

/**
 * 远程窗口只消费协议层的展示投影，不复制一份本地契约。
 * 设计取舍：这里只做类型重导出——运行期实例仍由主进程经加密通道取得，
 *   渲染层拿到的每一份数据都已在 agent-host 侧按白名单投影并脱敏。
 */
export type {
  RemoteApproval,
  RemoteExternalApproval,
  RemoteExternalSessionSummary,
  RemoteExternalSnapshot,
  RemoteExternalDelta,
  RemoteHarnessEntry,
  RemoteMessage,
  RemoteNotice,
  RemoteRunReceipt,
  RemoteSnapshot,
};

/**
 * 出站连接阶段。
 * 失败边界：`pairing` 表示主机正在等本机用户确认，不是错误；只有 `failed` 需要展示原因并允许重试。
 */
export type RemoteLinkPhase = 'idle' | 'connecting' | 'pairing' | 'connected' | 'failed';

/** 出站当前生效的连接线路：直连局域网、Tailscale 或自部署 Relay。 */
export type RemoteHostTransport = 'lan' | 'tailnet' | 'relay';

/** 设置页「连接其他电脑」列表中的一台已配对主机。 */
export interface RemoteHostSummary {
  /** 主机静态公钥的 SHA-256 十六进制；配对记录与窗口登记都以它为主键。 */
  readonly hostId: string;
  readonly name: string;
  /** 连接地址；只保留配对时写入的那一条，不做多地址回退。 */
  readonly url: string;
  /** 供人眼核对的主机公钥指纹。 */
  readonly fingerprint: string;
  readonly phase: RemoteLinkPhase;
  /** 已连接时的实际传输路径；未连接或配对中为空。 */
  readonly transport?: RemoteHostTransport;
  /** 是否配置了备用或纯中继 Relay 路由，供离线时展示线路提示。 */
  readonly hasRelay?: boolean;
  /** `failed` 时的固定错误码；其余阶段为空。 */
  readonly reason?: string;
  readonly pairedAt: number;
  readonly lastSeenAt: number | null;
  /** 是否已有远程窗口绑定这台主机。 */
  /** 配对候选只用于显示进度，尚不能作为已保存主机打开。 */
  readonly provisional?: boolean;
  readonly windowOpen: boolean;
}

/** 设置页读取的出站主机列表；整份替换，不做增量补丁。 */
export interface RemoteHostList {
  readonly hosts: RemoteHostSummary[];
  /** 本机访问端 Ed25519 设备公钥指纹；等待主机确认配对时与主机弹窗逐字核对。 */
  readonly deviceFingerprint?: string;
}

/** 远程窗口启动时从主进程读取的绑定信息。 */
export interface RemoteWindowBinding {
  readonly hostId: string;
  readonly hostName: string;
  readonly url: string;
  readonly fingerprint: string;
  readonly phase: RemoteLinkPhase;
  readonly transport?: RemoteHostTransport;
  readonly reason?: string;
  /** 解析后的界面语言；远程窗口不读取本机设置存储，避免两个进程各存一份偏好。 */
  readonly locale: ResolvedDesktopLocale;
}

/**
 * 远程窗口允许调用的方法白名单。
 * 前置约束：主进程对每条调用再校验一次；这里的声明只用于渲染层类型收窄，
 *   不构成授权——真正的权限由主机按设备授权判定。
 */
export const REMOTE_WINDOW_METHODS = [
  'workspace.list',
  'workspace.listFiles',
  'workspace.readFile',
  'model.list',
  'harness.list',
  'session.list',
  'session.create',
  'session.attach',
  'session.detach',
  'session.history',
  'swarm.status',
  'bots.list',
  'bots.getSummary',
  'teams.list',
  'teams.getSummary',
  'session.rename',
  'session.pin',
  'session.archive',
  'session.delete',
  'session.setPermissionMode',
  'message.send',
  'run.cancel',
  'operation.get',
  'approval.reply',
  'media.stageBlob',
  'media.stageWorkspaceFile',
  'reference.candidates',
  'reference.search',
  'checkpoint.list',
  'checkpoint.diff',
  'remote.capabilities',
  'external.list',
  'external.open',
  'external.attach',
  'external.prompt',
  'external.setConfig',
  'external.approve',
  'external.cancel',
  'external.delete',
  'external.quota',
] as const;
export type RemoteWindowMethod = (typeof REMOTE_WINDOW_METHODS)[number];

/** 远程窗口端口：一次业务调用。 */
export interface RemoteWindowCall {
  readonly kind: 'call';
  readonly id: string;
  readonly method: string;
  readonly params: unknown;
}

/** 远程窗口端口：请求主进程重新建立到主机的连接。 */
export interface RemoteWindowReconnect {
  readonly kind: 'reconnect';
}

export type RemoteWindowRequest = RemoteWindowCall | RemoteWindowReconnect;

/** 远程窗口端口：调用结果；`error` 是固定错误码，不是主机内部措辞。 */
export type RemoteWindowReply =
  | { readonly kind: 'reply'; readonly id: string; readonly result: unknown }
  | { readonly kind: 'reply'; readonly id: string; readonly error: string };

/** 远程窗口端口：主机推送的会话增量或连接级通知。 */
export interface RemoteWindowEvent {
  readonly kind: 'event';
  readonly method: string;
  readonly subscriptionId: string | null;
  readonly params: unknown;
}

/** 远程窗口端口：连接阶段变化。 */
export interface RemoteWindowPhase {
  readonly kind: 'phase';
  readonly phase: RemoteLinkPhase;
  readonly transport?: RemoteHostTransport;
  readonly reason?: string;
}

/** 线路只在本次连接成功时有效，断开时清空，不沿用旧绑定的值。 */
export type RemotePhaseListener = (
  phase: RemoteLinkPhase,
  reason?: string,
  transport?: RemoteHostTransport,
) => void;

/** 端口只转发当前主机的回执、事件与阶段。 */
export type RemoteWindowMessage = RemoteWindowReply | RemoteWindowEvent | RemoteWindowPhase;

/** 配对链接的展示形态：解析失败时页面只显示原始文本，不尝试「猜」字段。 */
export interface ParsedPairingLink {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly name: string;
  readonly fingerprint: string;
}

/**
 * 供配对确认界面人工核对的短指纹：统一取前 16 位大写十六进制，每 4 位空格分组。
 * 设计取舍：与协议层 `shortDeviceFingerprint` 保持同一格式，避免渲染层直接依赖协议加密模块。
 */
export function formatShortFingerprint(fingerprint: string): string {
  const clean = fingerprint
    .replace(/[^0-9a-fA-F]/g, '')
    .slice(0, 16)
    .toUpperCase();
  return clean.match(/.{1,4}/g)?.join(' ') ?? clean;
}
