import { Buffer } from 'node:buffer';
import {
  DEFAULT_LIMITS,
  type EventPayloads,
  type JsonValue,
  type WireEvent,
  validateEvent,
} from '@kiturone/kapibala-host/protocol';

/** 发布输入不接受外部 sequence，避免调用者伪造流身份与水位。 */
export type EventChange = {
  [E in keyof EventPayloads]: { type: E; payload: EventPayloads[E]; runId?: string };
}[keyof EventPayloads];

/** 订阅与快照水位门控参数：按连接协商的增量能力决定可见事件集与连续序号。 */
export interface EventCapabilityFilter {
  readonly includeRetry?: boolean;
  readonly includeQuestion?: boolean;
}

const RETRY_EVENT_TYPES = new Set<WireEvent['type']>(['stream_reset', 'retry_scheduled']);
const QUESTION_EVENT_TYPES = new Set<WireEvent['type']>([
  'question_requested',
  'question_resolved',
]);

/** 判定事件是否属于仅向声明 `'retry'` 能力的客户端下发的重试扩展帧。 */
export function isRetryWireEvent(event: Pick<WireEvent, 'type'>): boolean {
  return RETRY_EVENT_TYPES.has(event.type);
}

/** 判定事件是否属于仅向声明 `'question'` 能力的客户端下发的交互提问扩展帧。 */
export function isQuestionWireEvent(event: Pick<WireEvent, 'type'>): boolean {
  return QUESTION_EVENT_TYPES.has(event.type);
}

function toFilterMask(filter?: boolean | EventCapabilityFilter): number {
  if (typeof filter === 'boolean') {
    return filter ? 3 : 0;
  }
  const includeRetry = filter?.includeRetry ?? true;
  const includeQuestion = filter?.includeQuestion ?? false;
  return (includeRetry ? 1 : 0) | (includeQuestion ? 2 : 0);
}

function acceptsEventForMask(event: Pick<WireEvent, 'type'>, mask: number): boolean {
  if (isRetryWireEvent(event) && (mask & 1) === 0) return false;
  if (isQuestionWireEvent(event) && (mask & 2) === 0) return false;
  return true;
}

/**
 * 按连接能力过滤活动事件快照并重排连续序号，同时在屏蔽 `retry` 时正确剥离 `stream_reset` 前半截文本。
 *
 * `baseSeqByMask` 为本轮启动前 `SessionEventFeed` 在各能力掩码下的历史水位基线，
 * 确保第 2 轮及之后的 `session/snapshot` 与 `feed.highWaterMarkFor(filter)` 严格连续对齐，
 * 避免重连或快照重放时被客户端按 `event.seq <= wireSequence` 静默丢弃。
 */
export function projectLiveEventsForClient(
  rawEvents: readonly WireEvent[],
  filter?: EventCapabilityFilter,
  baseSeqByMask?: readonly [number, number, number, number],
): JsonValue[] {
  const mask = toFilterMask(filter);
  const includeRetry = (mask & 1) !== 0;
  const projected: WireEvent[] = [];
  for (const event of rawEvents) {
    if (!includeRetry && event.type === 'stream_reset') {
      while (projected.length > 0) {
        const tail = projected.at(-1);
        if (tail?.type !== 'text_delta' && tail?.type !== 'thinking_delta') break;
        projected.pop();
      }
      continue;
    }
    if (!acceptsEventForMask(event, mask)) continue;
    projected.push(event);
  }
  let seq = baseSeqByMask?.[mask] ?? 0;
  return projected.map((event) => {
    seq += 1;
    return (event.seq === seq ? event : { ...event, seq }) as unknown as JsonValue;
  });
}

/**
 * 单会话实时事件扇出与多能力组合连续水位；不保留可重放历史，重连一律通过快照重建。
 *
 * 兼容性保证：
 * - 按 `(includeRetry, includeQuestion)` 四种能力组合各自维护单调连续序号 `seqByMask[0..3]`；
 * - 未声明对应扩展能力的旧客户端既不会收到未知事件类型，也不会观察到序号跳号触发 `RESYNC_REQUIRED`。
 */
export class SessionEventFeed {
  private readonly subscribers = new Map<(event: WireEvent, bytes: number) => void, number>();
  private readonly seqByMask: [number, number, number, number] = [0, 0, 0, 0];

  constructor(
    readonly serverInstanceId: string,
    readonly sessionId: string,
    readonly streamEpoch: string,
  ) {}

  /** 全量事件最高水位（`includeRetry = true` 且 `includeQuestion = true`）；在发布校验通过后递增。 */
  get highWaterMark(): number {
    return this.seqByMask[3];
  }

  /** 按连接是否启用 `'retry'` / `'question'` 能力读取对应连续序号水位。 */
  highWaterMarkFor(filter?: boolean | EventCapabilityFilter): number {
    return this.seqByMask[toFilterMask(filter)]!;
  }

  /** 复制当前全部四种能力掩码下的水位基线快照，供单轮实时事件快照续排序号。 */
  snapshotWaterMarks(): [number, number, number, number] {
    return [this.seqByMask[0], this.seqByMask[1], this.seqByMask[2], this.seqByMask[3]];
  }

  /** 校验单帧上限并仅对存在活跃订阅者的能力掩码惰性投影连续序号，避免逐订阅者 JSON 往返。 */
  publish(change: EventChange): WireEvent {
    const candidate = {
      ...change,
      serverInstanceId: this.serverInstanceId,
      sessionId: this.sessionId,
      streamEpoch: this.streamEpoch,
      seq: this.seqByMask[3] + 1,
    };
    const validated = validateEvent(candidate);
    if (!validated.ok) throw new Error('Invalid public event');
    const fullEncoded = JSON.stringify(validated.value);
    const bytes = Buffer.byteLength(fullEncoded);
    if (bytes > DEFAULT_LIMITS.maxFrameBytes - 128)
      throw new Error('Event requires bounded projection');

    const acceptedByMask: [boolean, boolean, boolean, boolean] = [false, false, false, false];
    for (let mask = 0; mask < 4; mask++) {
      if (acceptsEventForMask(validated.value, mask)) {
        this.seqByMask[mask] += 1;
        acceptedByMask[mask] = true;
      }
    }

    if (this.subscribers.size > 0) {
      const eventByMask: Array<WireEvent | undefined> = [
        undefined,
        undefined,
        undefined,
        undefined,
      ];
      for (const [subscriber, mask] of [...this.subscribers.entries()]) {
        if (!acceptedByMask[mask]) continue;
        let event = eventByMask[mask];
        if (!event) {
          const seq = this.seqByMask[mask]!;
          event = seq === validated.value.seq ? validated.value : { ...validated.value, seq };
          eventByMask[mask] = event;
        }
        try {
          subscriber(event, bytes);
        } catch {
          /* 观察者不能破坏事件的单调性。 */
        }
      }
    }
    return validated.value;
  }

  /** 是否存在未协商 `retry` 能力的订阅者（用于决定是否允许流中重置重试）。 */
  hasBaseOnlySubscriber(): boolean {
    for (const mask of this.subscribers.values()) {
      if ((mask & 1) === 0) return true;
    }
    return false;
  }

  /** 返回幂等取消句柄；按连接能力组合屏蔽未声明的扩展事件帧并重排连续序号。 */
  subscribe(
    listener: (event: WireEvent, bytes: number) => void,
    options?: EventCapabilityFilter,
  ): () => void {
    const mask =
      options === undefined
        ? 3
        : toFilterMask({
            includeRetry: options.includeRetry ?? true,
            includeQuestion: options.includeQuestion ?? false,
          });
    this.subscribers.set(listener, mask);
    return () => {
      this.subscribers.delete(listener);
    };
  }
}
