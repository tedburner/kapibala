import { type PendingReceiptStore, createMemoryReceiptStore } from '@kiturone/kapibala-client';
import {
  type PresentationEvent,
  type PresentationState,
  type ViewMessage,
  type ViewRetryStatus,
  type ViewTodoState,
  reducePresentation,
} from '@kiturone/kapibala-host/view-model';
import type {
  RemoteApproval,
  RemoteExternalApproval,
  RemoteExternalSessionSummary,
  RemoteExternalSnapshot,
  RemoteHarnessEntry,
  RemoteHostTransport,
  RemoteLinkPhase,
  RemoteSnapshot,
  RemoteWindowBinding,
} from '../../shared/remote-window.js';

/** 选中的远程外部代理及其可选显式子模型、推理档位与运行模式（与本机 `SelectedExternalHarness` 同形）。 */
export interface RemoteSelectedHarness {
  readonly id: string;
  readonly name: string;
  readonly modelId?: string;
  readonly modelName?: string;
  readonly thoughtLevel?: string;
  readonly thoughtLevelName?: string;
  readonly modeId?: string;
  readonly modeName?: string;
}

export {
  projectRemotePickerOptions,
  projectRemoteSidebar,
  remoteSessionKey,
} from './remote-projection.js';

/** 模型目录条目：与协议 `model.list` 结果同形的渲染层收窄视图。 */
export interface RemoteModelEntry {
  readonly id: string;
  readonly name: string;
  readonly modelName?: string;
  readonly providerKey?: string;
  readonly vendorName?: string;
  readonly supportsVision?: boolean;
  readonly supportsThinking?: boolean;
}

/** 厂商分组条目：与协议 `model.list.providers` 同形。 */
export interface RemoteProviderEntry {
  readonly key: string;
  readonly name: string;
}

/** 远程窗口的会话条目；只保留列表渲染需要的字段，不复用本机会话树结构。 */
export interface RemoteSessionItem {
  readonly conversationId: string;
  readonly title: string;
  readonly lastActivityAt: number;
  readonly messageCount: number;
  readonly pinned: boolean;
  readonly running: boolean;
  readonly approvalCount: number;
}

/** 单个远程工作区的会话分页快照，供侧栏复用 `WorkspaceTree` 展开多个工作区。 */
export interface RemoteWorkspaceSessions {
  readonly items: RemoteSessionItem[];
  readonly page: number;
  readonly pages: number;
  readonly total: number;
}

/** 远程窗口的全部可变状态；写入只发生在 hook 内，组件按只读方式消费。 */
export interface RemoteClientState {
  binding?: RemoteWindowBinding;
  phase: RemoteLinkPhase;
  transport?: RemoteHostTransport;
  reason?: string;
  workspaces: Array<{ id: string; name: string }>;
  workspaceId?: string;
  models: RemoteModelEntry[];
  providers: RemoteProviderEntry[];
  harnesses: RemoteHarnessEntry[];
  modelRevision?: string;
  defaultModelId?: string;
  /** 用户在输入坞显式选中的原生模型；缺省时沿用主机默认或会话模型。 */
  selectedModelId?: string;
  /** 用户在输入坞显式选中的 ACP / CLI 外部代理配置。 */
  selectedHarness?: RemoteSelectedHarness;
  /** 按工作区缓存的原生会话分页，支撑侧栏同时展开多个工作区并独立翻页。 */
  sessionsByWorkspace: Readonly<Record<string, RemoteWorkspaceSessions>>;
  /** 按工作区缓存的外部代理（ACP / CLI）会话列表。 */
  externalSessionsByWorkspace: Readonly<Record<string, readonly RemoteExternalSessionSummary[]>>;
  /** 各工作区折叠/展开状态；未记录的工作区默认仅展开当前活跃工作区。 */
  expandedWorkspaces: Readonly<Record<string, boolean>>;
  /** 当前是否处于新建对话草稿态（未落盘前可在输入坞自由切换原生模型与 ACP 代理）。 */
  draftMode: boolean;
  /** 当前打开的会话类型。 */
  activeSessionKind: 'native' | 'external';
  conversationId?: string;
  externalSessionId?: string;
  externalSession?: RemoteExternalSessionSummary;
  externalApprovals: RemoteExternalApproval[];
  externalConfigOptions?: RemoteExternalSnapshot['configOptions'];
  title?: string;
  messages: readonly ViewMessage[];
  todos?: ViewTodoState;
  retryStatus?: ViewRetryStatus;
  worktreeBranch?: string;
  permissionMode: 'Approval' | 'Plan';
  approvals: RemoteApproval[];
  running: boolean;
  historyCursor?: string;
  truncated: boolean;
  loading: boolean;
  busy: boolean;
  attached: boolean;
  confirmed: number;
  error?: string;
}

declare global {
  interface Window {
    kpblReceipt?: (host: string, key: string, operation?: string | null) => string | null;
  }
}

/** 桌面窗口通过主进程共享未确认操作；主进程拒绝访问时阻止发送，不能把读取失败视为没有回执。 */
function desktopReceipts(host: string): PendingReceiptStore {
  const call = typeof window !== 'undefined' ? window.kpblReceipt : undefined;
  if (!call) return createMemoryReceiptStore();
  const access = (key: string, value?: string | null) => {
    const result = call(host, key, value);
    if (result === null) throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    return result || undefined;
  };
  return {
    get: (key) => access(key),
    has: (key) => Boolean(access(key)),
    set: (key, value) => access(key, value),
    delete: (key) => access(key, null),
  };
}

const pendingByHost = new Map<string, PendingReceiptStore>();

/** 只在重新附着相同主机和会话后核对原操作，按 `hostId` 命名空间隔离。 */
export function pendingOperations(hostId: string): PendingReceiptStore {
  let operations = pendingByHost.get(hostId);
  if (!operations) {
    operations = desktopReceipts(hostId);
    pendingByHost.set(hostId, operations);
  }
  return operations;
}

/** 成功移除配对时彻底清理对应主机的内存与持久化回执记录。 */
export function forgetPendingOperations(hostId: string): void {
  pendingByHost.get(hostId)?.clear?.();
  pendingByHost.delete(hostId);
}

/** 首次绑定前禁用所有会话操作。 */
export const INITIAL_REMOTE_STATE: RemoteClientState = {
  phase: 'connecting',
  workspaces: [],
  models: [],
  providers: [],
  harnesses: [],
  sessionsByWorkspace: {},
  externalSessionsByWorkspace: {},
  expandedWorkspaces: {},
  draftMode: false,
  activeSessionKind: 'native',
  externalApprovals: [],
  permissionMode: 'Approval',
  messages: [],
  approvals: [],
  running: false,
  truncated: false,
  loading: false,
  busy: false,
  attached: false,
  confirmed: 0,
};

/** 生成一次发送的幂等键；渲染进程不一定有 `crypto.randomUUID`，逐段兜底到随机字节。 */
export function operationId(): string {
  const cryptoLike = globalThis.crypto;
  if (cryptoLike?.randomUUID) return cryptoLike.randomUUID();
  const bytes = cryptoLike.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

/** 判断 `timeline.delta` 载荷是否为外部代理会话的实时快照帧。 */
export function isRemoteExternalSnapshot(raw: unknown): raw is RemoteExternalSnapshot {
  return Boolean(raw && typeof raw === 'object' && 'session' in raw && 'messages' in raw);
}

/** 把桥接拒绝原因收敛成固定错误码；未知异常不向用户泄漏内部措辞。 */
export function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(message) ? message : 'REMOTE_FAILED';
}

/**
 * `openSession` 的附着结果。
 * `attached` 为 false 时，`code` 是已向用户展示的错误码；`code` 缺省表示本次附着被更新的一次打开取代，界面没有报错。
 */
export interface RemoteOpenResult {
  readonly attached: boolean;
  readonly code?: string;
}

/** 明确表示目标会话在主机上已不存在的错误码。 */
const SESSION_GONE_CODES: ReadonlySet<string> = new Set([
  'SESSION_NOT_FOUND',
  'NOT_FOUND',
  'SESSION_DELETED',
]);

/**
 * 附着失败后是否保留「已创建但尚未发出首句」的会话记录，供下次重试继续复用。
 * 前置约束：`code` 取自 `RemoteOpenResult.code`。
 * 失败边界：被取代（无错误码）、断线、授权类以及一切未知错误都保留记录，避免一次网络抖动就多建一个空会话；
 *   只有会话确定已不存在时才丢弃，否则每次重试都会附着失败，草稿永远发不出去。
 */
export function keepCreatedSessionAfterAttachFailure(code: string | undefined): boolean {
  return code === undefined || !SESSION_GONE_CODES.has(code);
}

/**
 * 把主机快照转成展示状态。
 * 前置约束：视图身份先留空——快照不携带分支与展示代际，必须由第一条增量补齐；
 *   在补齐之前到达的增量按「同一次附着」处理，补齐之后只接受同一分支。
 * 设计取舍：快照与增量共用宿主归约器，临时消息、流式块与历史替换的合并规则只有一份。
 */
export function toPresentation(snapshot: RemoteSnapshot): PresentationState {
  return {
    identity: { conversationId: snapshot.conversationId, branchId: '', viewEpoch: -1 },
    sequence: snapshot.sequence,
    messages: [...snapshot.messages],
    pendingMessages: [...snapshot.pendingMessages],
    order: [...snapshot.order],
    expanded: {},
    notices: [...snapshot.notices],
    ...(snapshot.operation ? { operation: snapshot.operation } : {}),
    ...(snapshot.todos ? { todos: snapshot.todos } : {}),
    ...(snapshot.retryStatus ? { retryStatus: snapshot.retryStatus } : {}),
  };
}

/**
 * 校验远程序列连续性并归约一条会话增量；跳号时返回 `'gap'` 提示调用方重新拉取权威快照。
 */
export function reduceRemoteEvent(
  current: PresentationState,
  params: unknown,
): { status: 'gap' } | { status: 'ignored' } | { status: 'updated'; state: PresentationState } {
  const payload = params as { seq?: number; event?: PresentationEvent };
  const event = payload.event;
  if (!event || typeof event !== 'object') return { status: 'ignored' };
  const seq = typeof payload.seq === 'number' ? payload.seq : event.sequence;
  if (seq <= current.sequence) return { status: 'ignored' };
  if (seq > current.sequence + 1) return { status: 'gap' };
  const base = !current.identity.branchId
    ? {
        ...current,
        identity: {
          conversationId: event.conversationId,
          branchId: event.branchId,
          viewEpoch: event.viewEpoch,
        },
      }
    : current;
  if (base.identity.branchId !== event.branchId) return { status: 'ignored' };
  const next = reducePresentation(base, event);
  return next === base ? { status: 'ignored' } : { status: 'updated', state: next };
}

/** 已在主机落盘、但尚未成功发出首句的会话；仅供失败重试时复用。 */
export interface PendingCreatedSession {
  readonly workspaceId: string;
  readonly conversationId: string;
}

/**
 * 判断待复用会话能否用于本次草稿发送。
 * 前置约束：必须与当前工作区一致。
 * 失败边界：会话已出现在列表且含消息（用户已在别处使用）时返回 undefined，改为新建。
 */
export function reusableCreatedSession(
  state: Pick<RemoteClientState, 'workspaceId' | 'sessionsByWorkspace'>,
  pending: PendingCreatedSession | undefined,
): PendingCreatedSession | undefined {
  if (!pending || pending.workspaceId !== state.workspaceId) return undefined;
  const listed: RemoteWorkspaceSessions | undefined =
    state.sessionsByWorkspace[pending.workspaceId];
  const item = listed?.items.find((entry) => entry.conversationId === pending.conversationId);
  if (item && item.messageCount > 0) return undefined;
  return pending;
}

/** 仅投影已选配置，缺失的目录选项不推断默认值。 */
export function harnessFromSnapshot(snap: RemoteExternalSnapshot): RemoteSelectedHarness {
  const opts = snap.configOptions ?? [];
  const find = (cat: 'model' | 'mode' | 'thought_level') => opts.find((o) => o.category === cat);
  const mOpt = find('model');
  const tOpt = find('thought_level');
  const modeOpt = find('mode');
  const mName = mOpt?.options.find((o) => o.value === mOpt.currentValue)?.name;
  const tName = tOpt?.options.find((o) => o.value === tOpt.currentValue)?.name;
  const modeName = modeOpt?.options.find((o) => o.value === modeOpt.currentValue)?.name;
  return {
    id: snap.session.harnessId,
    name: snap.session.harnessName,
    ...(mOpt?.currentValue ? { modelId: mOpt.currentValue, modelName: mName } : {}),
    ...(tOpt?.currentValue ? { thoughtLevel: tOpt.currentValue, thoughtLevelName: tName } : {}),
    ...(modeOpt?.currentValue ? { modeId: modeOpt.currentValue, modeName } : {}),
  };
}
