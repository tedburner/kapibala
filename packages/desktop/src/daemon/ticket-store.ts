import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { GatewayWindowRole } from '../shared/daemon-protocol.js';

/** 默认连接票据有效期（10 秒）。 */
export const DEFAULT_TICKET_TTL_MS = 10_000;

/** 一张已签发的一次性回环 WS 连接票据元数据。 */
export interface IssuedConnectionTicket {
  readonly token: string;
  readonly instanceId: string;
  readonly windowId: number;
  readonly navGen: number;
  readonly role: GatewayWindowRole;
  readonly allowedHostId?: string;
  readonly origin: string;
  readonly expiresAt: number;
}

/**
 * Local Daemon 一次性票据仓库：管理 256-bit 随机连接票据。
 *
 * 前置约束：
 * - 每张连接票据严格绑定 `instanceId + windowId + navGen + role + allowedHostId + origin`；
 * - 消费采用原子删除，单张票绝不可复用；窗口刷新、关闭、角色切换或实例换代立即撤销相关旧票。
 */
export class DaemonTicketStore {
  private readonly tickets = new Map<string, IssuedConnectionTicket>();

  constructor(
    private readonly instanceId: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** 签发一张 256-bit 随机一次性连接票据。 */
  issueConnectionTicket(input: {
    readonly windowId: number;
    readonly navGen: number;
    readonly role: GatewayWindowRole;
    readonly allowedHostId?: string;
    readonly origin: string;
    readonly ttlMs?: number;
  }): IssuedConnectionTicket {
    this.pruneExpired();
    if (input.role === 'remote' && !input.allowedHostId) {
      throw new Error('REMOTE_TICKET_REQUIRES_HOST_ID');
    }
    const token = randomBytes(32).toString('base64url');
    const ticket: IssuedConnectionTicket = {
      token,
      instanceId: this.instanceId,
      windowId: input.windowId,
      navGen: input.navGen,
      role: input.role,
      ...(input.allowedHostId ? { allowedHostId: input.allowedHostId } : {}),
      origin: input.origin,
      expiresAt: this.now() + (input.ttlMs ?? DEFAULT_TICKET_TTL_MS),
    };
    this.tickets.set(token, ticket);
    return ticket;
  }

  /**
   * 原子校验并消费一张连接票据；Origin 不符、过期、不存在或实例不符一律返回 `null`。
   */
  consumeConnectionTicket(token: string, origin: string): IssuedConnectionTicket | null {
    this.pruneExpired();
    const record = this.tickets.get(token);
    if (!record) return null;
    // 原子移除，无论后续 Origin 校验是否通过均不得二次复用
    this.tickets.delete(token);
    if (record.instanceId !== this.instanceId) return null;
    if (record.expiresAt <= this.now()) return null;
    if (!constantTimeEquals(record.origin, origin)) return null;
    return record;
  }

  /** 按窗口撤销其未消费的连接票据（窗口刷新、销毁或角色变化时调用）。 */
  revokeWindow(windowId: number, maxNavGen?: number): number {
    let removed = 0;
    for (const [token, ticket] of [...this.tickets.entries()]) {
      if (ticket.windowId === windowId && (maxNavGen === undefined || ticket.navGen <= maxNavGen)) {
        this.tickets.delete(token);
        removed += 1;
      }
    }
    return removed;
  }

  private pruneExpired(): void {
    const t = this.now();
    for (const [token, ticket] of this.tickets.entries()) {
      if (ticket.expiresAt <= t) this.tickets.delete(token);
    }
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
