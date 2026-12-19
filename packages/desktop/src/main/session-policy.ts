import type {
  OnBeforeRequestListenerDetails,
  OnBeforeSendHeadersListenerDetails,
  Session,
} from 'electron';
import { LOCAL_WS_PATH } from '../shared/daemon-protocol.js';

/** 两步同步注票在 Main 侧登记的单槽内存凭据。 */
export interface PendingTicketSlot {
  readonly token: string;
  readonly webContentsId: number;
  readonly navGen: number;
  readonly expectedMainFrameUrl: string;
  readonly loopbackEndpoint: string;
  readonly expiresAt: number;
}

/** 模拟或真实的 `onBeforeSendHeaders` 请求上下文。 */
export interface SendHeadersCheckInput {
  readonly webContentsId: number;
  readonly isMainFrame: boolean;
  readonly mainFrameUrl: string;
  readonly navGen: number;
  readonly resourceType: string;
  readonly url: string;
  readonly requestHeaders: Record<string, string>;
}

/**
 * Electron Main 侧两步同步注票槽位仓库。
 *
 * 设计取舍：
 * - Step 1：Renderer 经受控 preload IPC 声明连接意图 → Main 异步向 Daemon 取票并写入单槽内存缓存；
 * - Step 2：Renderer 发起 `new WebSocket('ws://127.0.0.1:<port>/local')` → `onBeforeSendHeaders`
 *   同步核验窗口、主帧、导航代际、预期页面、无查询串、无自带认证头，然后原子消费槽位并注入 `Authorization`；
 * - 票据永不交给 Renderer，也不在 `onBeforeSendHeaders` 网络钩子里做异步跨进程 I/O。
 */
export class TicketSlotRegistry {
  private readonly slots = new Map<number, PendingTicketSlot>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** 为指定窗口写入（或覆写）单槽连接票据。 */
  stage(slot: PendingTicketSlot): void {
    this.slots.set(slot.webContentsId, slot);
  }

  /** 窗口刷新、导航或销毁时撤销其未消费槽位。 */
  revoke(webContentsId: number): void {
    this.slots.delete(webContentsId);
  }

  /**
   * 同步核验并原子消费槽位以注入 `Authorization: Bearer …`。
   * 失败边界：任何一项不匹配（子帧、查询串、重定向、自带认证头、导航换代、端点不符、过期）
   *   一律返回 `{ cancel: true }` 并清除槽位，严禁放行未认证或越权升级请求。
   */
  resolveForBeforeSendHeaders(
    input: SendHeadersCheckInput,
  ):
    | { readonly cancel: true; readonly reason: string }
    | { readonly cancel: false; readonly requestHeaders: Record<string, string> } {
    // 子帧无权触碰或消耗主帧的待用连接票据，先于槽位消费直接拒绝。
    if (!input.isMainFrame) {
      return { cancel: true, reason: 'subframe_forbidden' };
    }
    const slot = this.slots.get(input.webContentsId);
    if (!slot) {
      return { cancel: true, reason: 'missing_staged_ticket' };
    }
    // 原子消费：无论后续主帧校验是否通过均立即清槽，防重放
    this.slots.delete(input.webContentsId);

    if (slot.expiresAt <= this.now()) {
      return { cancel: true, reason: 'ticket_expired' };
    }
    if (input.resourceType !== 'webSocket') {
      return { cancel: true, reason: 'invalid_resource_type' };
    }
    if (input.navGen !== slot.navGen) {
      return { cancel: true, reason: 'nav_generation_mismatch' };
    }
    if (input.mainFrameUrl !== slot.expectedMainFrameUrl) {
      return { cancel: true, reason: 'main_frame_url_mismatch' };
    }
    // 精确匹配确切回环端点，拒绝查询串与路径穿越
    if (input.url !== `${slot.loopbackEndpoint}${LOCAL_WS_PATH}`) {
      return { cancel: true, reason: 'endpoint_mismatch' };
    }
    const hasCallerAuth = Object.keys(input.requestHeaders).some(
      (key) => key.toLowerCase() === 'authorization',
    );
    if (hasCallerAuth) {
      return { cancel: true, reason: 'caller_auth_header_forbidden' };
    }

    return {
      cancel: false,
      requestHeaders: {
        ...input.requestHeaders,
        Authorization: `Bearer ${slot.token}`,
      },
    };
  }
}

/** 单窗口在共享 Session 分发器中登记的请求拦截规则。 */
export interface WindowRequestPolicy {
  readonly webContentsId: number;
  readonly getMainFrameUrl: () => string;
  readonly getNavGen: () => number;
  readonly isMainFrame: (
    details: OnBeforeRequestListenerDetails | OnBeforeSendHeadersListenerDetails,
  ) => boolean;
  readonly allowRequest: (details: OnBeforeRequestListenerDetails) => boolean;
  readonly loopbackEndpoint?: () => string | null;
}

interface SessionDispatcher {
  readonly policies: Map<number, WindowRequestPolicy>;
  tickets: TicketSlotRegistry;
}

const sessionDispatchers = new WeakMap<Session, SessionDispatcher>();

/**
 * 按 Electron `Session` 单例注册 `onBeforeRequest` 与 `onBeforeSendHeaders` 分发器。
 *
 * 设计取舍：Electron 每个 `Session` 仅允许挂载一个 `webRequest` 回调（后注册会覆盖前者）。
 *   统一经本分发器按 `webContentsId` 路由，避免多窗口共享 `defaultSession` 时互相覆盖安全策略，
 *   同时在 `onBeforeSendHeaders` 对回环 `/local` WebSocket 请求执行两步同步注票。
 */
export function registerWindowSessionPolicy(
  targetSession: Session,
  policy: WindowRequestPolicy,
  tickets: TicketSlotRegistry,
): () => void {
  let dispatcher = sessionDispatchers.get(targetSession);
  if (!dispatcher) {
    dispatcher = { policies: new Map(), tickets };
    sessionDispatchers.set(targetSession, dispatcher);

    targetSession.webRequest.onBeforeRequest((details, callback) => {
      try {
        const entry =
          details.webContentsId !== undefined
            ? dispatcher!.policies.get(details.webContentsId)
            : undefined;
        if (entry) {
          callback({ cancel: !entry.allowRequest(details) });
          return;
        }
        // 部分自定义协议或浏览器内部子资源请求不携带 webContentsId，按当前 Session 已登记策略联合判定。
        for (const policy of dispatcher!.policies.values()) {
          if (policy.allowRequest(details)) {
            callback({ cancel: false });
            return;
          }
        }
        callback({ cancel: true });
      } catch {
        // 策略回调异常时按 fail-closed 拦截，防止挂起网络请求。
        callback({ cancel: true });
      }
    });

    targetSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const entry =
        details.webContentsId !== undefined
          ? dispatcher!.policies.get(details.webContentsId)
          : undefined;
      const endpoint = entry?.loopbackEndpoint?.();
      if (entry && endpoint && details.url.startsWith(`${endpoint}${LOCAL_WS_PATH}`)) {
        const decision = dispatcher!.tickets.resolveForBeforeSendHeaders({
          webContentsId: entry.webContentsId,
          isMainFrame: entry.isMainFrame(details),
          mainFrameUrl: entry.getMainFrameUrl(),
          navGen: entry.getNavGen(),
          resourceType: details.resourceType,
          url: details.url,
          requestHeaders: details.requestHeaders,
        });
        if (decision.cancel) {
          callback({ cancel: true });
          return;
        }
        callback({ cancel: false, requestHeaders: decision.requestHeaders });
        return;
      }
      callback({ cancel: false, requestHeaders: details.requestHeaders });
    });
  }

  dispatcher.tickets = tickets;
  dispatcher.policies.set(policy.webContentsId, policy);
  return () => {
    dispatcher!.policies.delete(policy.webContentsId);
    dispatcher!.tickets.revoke(policy.webContentsId);
  };
}

/** 读取指定窗口在共享 Session 分发器中登记的当前导航代际。 */
export function getWindowNavGen(targetSession: Session, webContentsId: number): number {
  return sessionDispatchers.get(targetSession)?.policies.get(webContentsId)?.getNavGen() ?? 0;
}
