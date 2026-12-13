import { timingSafeEqual } from 'node:crypto';
import {
  type AuthorizationResult,
  INVITATION_CODE_LENGTH,
} from '@kiturone/kapibala-protocol/noise';
import { REMOTE_LIMITS } from '@kiturone/kapibala-protocol/remote';

/** 一张待使用邀请：单次、限时，使用后立即作废。 */
export interface Invitation {
  readonly code: Uint8Array;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** 一台等待本机用户确认的设备。 */
export interface PendingPairing {
  readonly pairingId: string;
  readonly deviceKey: string;
  readonly deviceName: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** 设备提交邀请码后的归类结果。 */
export type PairingDecision =
  | { readonly kind: 'known_device' }
  | {
      readonly kind: 'pending_confirmation';
      readonly pairingId: string;
      readonly verdict: Promise<AuthorizationResult>;
    }
  | { readonly kind: 'rejected'; readonly reasonCode: string };

/**
 * 配对状态机：邀请码签发、单次消费、待确认槽位与超时。
 * 前置约束：同一时刻最多一张邀请、最多一台待确认设备；两者都是「本机用户正在操作」的短窗口状态。
 * 失败边界：邀请码比较走定长比较，错码与过期码返回同一原因码，避免用错误码差异探测邀请是否有效。
 * 设计取舍：邀请码只存在内存——重启后旧邀请必然失效，这比持久化一张可能被复制走的凭据更安全。
 */
export class PairingCoordinator {
  private invitation?: Invitation;
  private pending?: {
    request: PendingPairing;
    resolve: (result: AuthorizationResult) => void;
    timer: ReturnType<typeof setTimeout>;
  };

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly randomId: () => string = () => crypto.randomUUID(),
  ) {}

  /** 当前邀请；已过期时同步清理，保证调用方拿到的总是可用邀请或空。 */
  current(): Invitation | undefined {
    this.expire();
    return this.invitation;
  }

  /** 当前待确认设备；过期后自动作废。 */
  waiting(): PendingPairing | undefined {
    this.expire();
    return this.pending?.request;
  }

  /** 签发一张新邀请；重复签发会作废旧邀请（单张有效）。 */
  issue(): Invitation {
    const createdAt = this.now();
    const invitation: Invitation = {
      code: crypto.getRandomValues(new Uint8Array(INVITATION_CODE_LENGTH)),
      createdAt,
      expiresAt: createdAt + REMOTE_LIMITS.invitationTtlMs,
    };
    this.cancel('INVITATION_INVALID');
    this.invitation = invitation;
    return invitation;
  }

  /** 撤销当前邀请；已使用或已过期的邀请无需撤销。 */
  cancel(reasonCode = 'SERVICE_INVALIDATED'): void {
    this.invitation = undefined;
    this.finish({ status: 'rejected', reasonCode });
  }

  /**
   * 判定设备提交的邀请码。
   * 前置约束：`known` 表示该设备指纹已在授权列表里；已知设备不需要邀请码。
   */
  decide(input: {
    deviceKey: string;
    deviceName: string;
    invitationCode: Uint8Array;
    known: boolean;
  }): PairingDecision {
    this.expire();
    if (input.known) return { kind: 'known_device' };
    const invitation = this.invitation;
    if (!invitation || !constantTimeEqual(invitation.code, input.invitationCode))
      return { kind: 'rejected', reasonCode: 'INVITATION_INVALID' };
    if (this.pending) return { kind: 'rejected', reasonCode: 'PAIRING_BUSY' };
    const createdAt = this.now();
    const request: PendingPairing = {
      pairingId: this.randomId(),
      deviceKey: input.deviceKey,
      deviceName: input.deviceName,
      createdAt,
      expiresAt: Math.min(invitation.expiresAt, createdAt + REMOTE_LIMITS.pairingConfirmMs),
    };
    // 裁决与槽位同步登记，重签和断连均能唤醒原连接；迟到的超时不得释放新请求。
    const verdict = new Promise<AuthorizationResult>((resolve) => {
      const timer = setTimeout(
        () => {
          if (this.pending?.request === request)
            this.finish({ status: 'rejected', reasonCode: 'PAIRING_TIMEOUT' });
        },
        Math.max(0, request.expiresAt - this.now()),
      );
      timer.unref?.();
      this.pending = { request, resolve, timer };
    });
    return { kind: 'pending_confirmation', pairingId: request.pairingId, verdict };
  }

  /** 仅允许同步授权落盘；失败时不消费邀请，由服务按存储故障策略撤销共享。 */
  approve(pairingId: string, persist: (request: PendingPairing) => void): PendingPairing {
    const request = this.waiting();
    if (!request || request.pairingId !== pairingId) throw new Error('PAIRING_NOT_FOUND');
    persist(request);
    this.invitation = undefined;
    this.finish({ status: 'authorized' });
    return request;
  }

  /** 拒绝或断连只释放匹配的请求，不延长邀请码原有期限。 */
  settle(pairingId: string, reasonCode = 'PAIRING_DENIED'): PendingPairing | undefined {
    const request = this.waiting();
    if (request?.pairingId !== pairingId) return undefined;
    this.finish({ status: 'rejected', reasonCode });
    return request;
  }

  private finish(result: AuthorizationResult): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  /** 邀请期限与人工确认期限独立，只有前者到期时才撤销邀请码。 */
  private expire(): void {
    const now = this.now();
    if (this.invitation && this.invitation.expiresAt <= now) this.invitation = undefined;
    if (this.pending && this.pending.request.expiresAt <= now)
      this.finish({ status: 'rejected', reasonCode: 'PAIRING_TIMEOUT' });
  }
}

/** 定长比较；长度不同也返回 false，且不因长度差异提前返回可观测的时间差。 */
function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  return timingSafeEqual(Buffer.from(left), Buffer.from(right));
}
