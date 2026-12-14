/**
 * 子连接流控计费。
 *
 * 前置约束：每条子连接按方向独立计费；`h` 表示主机到访问端，`c` 表示访问端到主机。
 * 计数单位是转发帧的 base64 载荷长度，作为实际字节的上界近似——Worker 不解码载荷，
 * 也不应该为了精确计数而解开密文信封。
 *
 * 失败边界：超过 `RELAY_MAX_PENDING_BYTES` 或 `RELAY_MAX_PENDING_FRAMES` 时返回
 * `backpressure`，调用方只关闭那一条子连接；欠账以 0 为下限，重复确认不会把额度算多。
 *
 * 设计取舍：未确认额度既是发送端可继续发送的窗口，也是休眠判据——唤醒时无法恢复
 * 逐帧计数，所以只要有欠账就把该子连接关闭，让端点重新附着。
 */
import {
  RELAY_ACK_BYTES,
  RELAY_ACK_DELAY_MS,
  RELAY_ACK_FRAMES,
  RELAY_MAX_PENDING_BYTES,
  RELAY_MAX_PENDING_FRAMES,
} from '@kiturone/kapibala-protocol/relay';

/** 计费方向：`h` 主机到访问端，`c` 访问端到主机。 */
export type RelayFlowDirection = 'h' | 'c';

interface FlowState {
  pendingBytes: number;
  pendingFrames: number;
  ackBytes: number;
  ackFrames: number;
  ackSince: number | null;
}

/** 单条子连接的双向计费状态。 */
export interface ChildFlow {
  h: FlowState | null;
  c: FlowState | null;
}

/** 计费表：键是子连接标识，值是双向状态。 */
export type CreditLedger = Map<string, ChildFlow>;

/** 发给发送端的批量确认。 */
export interface CreditGrant {
  readonly childId: string;
  readonly direction: RelayFlowDirection;
  readonly bytes: number;
  readonly frames: number;
}

/** 创建空计费表。 */
export function createCreditLedger(): CreditLedger {
  return new Map();
}

/**
 * 登记一帧已转发数据。
 *
 * 前置约束：调用方必须先把帧真正发给接收端再登记（或先登记再发送但失败时回滚），
 * 这里只按上限判断是否还能继续发。
 * 失败边界：返回 `backpressure` 时不修改任何计数，调用方必须关闭该子连接。
 */
export function noteSend(
  ledger: CreditLedger,
  childId: string,
  direction: RelayFlowDirection,
  bytes: number,
  now: number,
): 'ok' | 'backpressure' {
  const flow = ensureFlow(ledger, childId, direction);
  if (
    flow.pendingFrames + 1 > RELAY_MAX_PENDING_FRAMES ||
    flow.pendingBytes + bytes > RELAY_MAX_PENDING_BYTES
  ) {
    return 'backpressure';
  }
  flow.pendingBytes += bytes;
  flow.pendingFrames += 1;
  flow.ackBytes += bytes;
  flow.ackFrames += 1;
  if (flow.ackSince === null) flow.ackSince = now;
  return 'ok';
}

/**
 * 应用一次确认，释放发送端额度。
 *
 * 设计取舍：确认值可能大于 Worker 记的欠账（对端计数口径略有差异，或两端重复确认），
 * 因此逐项取小值夹紧，不做相等性校验，避免把计数差异升级成断连。
 */
export function applyAck(
  ledger: CreditLedger,
  childId: string,
  direction: RelayFlowDirection,
  bytes: number,
  frames: number,
): void {
  const flow = ledger.get(childId)?.[direction] ?? null;
  if (!flow) return;
  const releasedBytes = Math.min(flow.pendingBytes, Math.max(0, bytes));
  const releasedFrames = Math.min(flow.pendingFrames, Math.max(0, frames));
  flow.pendingBytes -= releasedBytes;
  flow.pendingFrames -= releasedFrames;
  flow.ackBytes = Math.max(0, flow.ackBytes - releasedBytes);
  flow.ackFrames = Math.max(0, flow.ackFrames - releasedFrames);
  if (flow.ackBytes === 0 && flow.ackFrames === 0) flow.ackSince = null;
}

/**
 * 取出到期的批量确认。
 *
 * 触发条件：累计 8 帧、128 KiB，或低流量尾部等待超过 100 毫秒。取出的额度过户
 * 给发送端，本表同步扣减，因此调用方必须真的把确认发出去或丢弃。
 */
export function collectDueAcks(
  ledger: CreditLedger,
  now: number,
  directions: readonly RelayFlowDirection[],
): CreditGrant[] {
  const grants: CreditGrant[] = [];
  for (const [childId, flow] of ledger) {
    for (const direction of directions) {
      const state = flow[direction];
      if (!state) continue;
      if (state.ackBytes === 0 && state.ackFrames === 0) continue;
      const due =
        state.ackBytes >= RELAY_ACK_BYTES ||
        state.ackFrames >= RELAY_ACK_FRAMES ||
        (state.ackSince !== null && now - state.ackSince >= RELAY_ACK_DELAY_MS);
      if (!due) continue;
      const bytes = Math.min(state.ackBytes, state.pendingBytes);
      const frames = Math.min(state.ackFrames, state.pendingFrames);
      state.pendingBytes -= bytes;
      state.pendingFrames -= frames;
      state.ackBytes -= bytes;
      state.ackFrames -= frames;
      if (state.ackBytes === 0 && state.ackFrames === 0) state.ackSince = null;
      if (bytes === 0 && frames === 0) continue;
      grants.push({ childId, direction, bytes, frames });
    }
  }
  return grants;
}

/** 是否存在未确认欠账：决定是否在 attachment 上打「在途」标记。 */
export function hasInflight(ledger: CreditLedger, childId: string): boolean {
  const flow = ledger.get(childId);
  if (!flow) return false;
  return [flow.h, flow.c].some(
    (state) => state !== null && (state.pendingBytes > 0 || state.pendingFrames > 0),
  );
}

/** 最近一次尾部确认的到期时刻；没有待确认数据时返回 null，避免无意义的 alarm。 */
export function nextAckDeadline(
  ledger: CreditLedger,
  directions: readonly RelayFlowDirection[],
): number | null {
  let next: number | null = null;
  for (const flow of ledger.values()) {
    for (const direction of directions) {
      const state = flow[direction];
      if (!state || state.ackSince === null) continue;
      if (state.ackBytes === 0 && state.ackFrames === 0) continue;
      const at = state.ackSince + RELAY_ACK_DELAY_MS;
      next = next === null ? at : Math.min(next, at);
    }
  }
  return next;
}

/** 单条子连接的欠账快照，供测试与诊断使用。 */
export function pendingOf(
  ledger: CreditLedger,
  childId: string,
  direction: RelayFlowDirection,
): { bytes: number; frames: number } {
  const state = ledger.get(childId)?.[direction];
  if (!state) return { bytes: 0, frames: 0 };
  return { bytes: state.pendingBytes, frames: state.pendingFrames };
}

/** 丢弃子连接的全部计费状态。 */
export function dropChild(ledger: CreditLedger, childId: string): void {
  ledger.delete(childId);
}

function ensureFlow(
  ledger: CreditLedger,
  childId: string,
  direction: RelayFlowDirection,
): FlowState {
  let flow = ledger.get(childId);
  if (!flow) {
    flow = { h: null, c: null };
    ledger.set(childId, flow);
  }
  let state = flow[direction];
  if (!state) {
    state = { pendingBytes: 0, pendingFrames: 0, ackBytes: 0, ackFrames: 0, ackSince: null };
    flow[direction] = state;
  }
  return state;
}
