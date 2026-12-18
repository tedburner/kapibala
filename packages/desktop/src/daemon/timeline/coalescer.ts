import type { TimelineItemKind } from '@kiturone/kapibala-protocol/remote';

/** 单条消息正文的本机序列化 UTF-8 上限（256 KiB）。 */
export const MAX_LOCAL_MESSAGE_BYTES = 256 * 1024;
/** 单条工具负载的本机序列化 UTF-8 上限（64 KiB）。 */
export const MAX_LOCAL_TOOL_BYTES = 64 * 1024;
/** 结构化负载允许的最大递归深度。 */
export const MAX_PAYLOAD_DEPTH = 64;
/** 默认合并窗口（60ms）。 */
export const DEFAULT_COALESCE_WINDOW_MS = 60;

/** 适配器提交给 Coalescer 的未编号增量输入。 */
export interface CoalescerInput {
  readonly sessionId: string;
  readonly epoch: number;
  readonly turnId: string;
  readonly kind: TimelineItemKind;
  readonly messageId?: string;
  readonly blockId?: string;
  readonly toolCallId?: string;
  readonly text?: string;
  readonly payload?: Record<string, unknown>;
  readonly terminal?: boolean;
  readonly createdAt?: number;
}

/** Coalescer 合并裁剪后待提交的规范记录（尚未分配 `seq`）。 */
export interface CoalescedRecord {
  readonly sessionId: string;
  readonly epoch: number;
  readonly turnId: string;
  readonly kind: TimelineItemKind;
  readonly messageId?: string;
  readonly blockId?: string;
  readonly toolCallId?: string;
  readonly text?: string;
  readonly truncated?: boolean;
  readonly payload?: Record<string, unknown>;
  readonly terminal?: boolean;
  readonly createdAt: number;
}

/**
 * 按完整 Unicode 码点将字符串裁剪至指定 UTF-8 字节上限，并复制保留片段以释放原大串引用。
 */
export function clampUtf8ByCodePoint(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  // 回退跳过 UTF-8 续字节（10xxxxxx），避免切在多字节码点中间
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = Buffer.from(buf.subarray(0, end)).toString('utf8');
  return { text: sliced, truncated: true };
}

/** 限制结构化负载递归深度与总序列化字节，超限时降级为有界摘要。 */
export function boundPayload(
  payload: Record<string, unknown> | undefined,
  maxBytes: number,
): { readonly payload?: Record<string, unknown>; readonly truncated: boolean } {
  if (!payload) return { truncated: false };
  const depthClamped = clampDepth(payload, 0);
  const serialized = Buffer.from(JSON.stringify(depthClamped), 'utf8');
  if (serialized.length <= maxBytes) {
    return { payload: depthClamped as Record<string, unknown>, truncated: false };
  }
  const preview = clampUtf8ByCodePoint(serialized.toString('utf8'), Math.min(4096, maxBytes - 128));
  return {
    payload: {
      __truncatedSummary: true,
      originalBytes: serialized.length,
      preview: preview.text,
    },
    truncated: true,
  };
}

function clampDepth(value: unknown, depth: number): unknown {
  if (depth >= MAX_PAYLOAD_DEPTH) return '[max_depth_exceeded]';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 256).map((item) => clampDepth(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = clampDepth(v, depth + 1);
  }
  return out;
}

/**
 * 单会话 60ms 增量合并器（先合并再编号）。
 *
 * 前置约束：同一会话串行提交；只合并相邻、同代、同回合、同消息、同块且同类的文本片段，
 *   或同一 `toolCallId` 的非终态更新。
 * 失败边界：首片或距上次刷新已满 60ms 立即提交；切换标识、终态、审批、提问与停机前强制 flush
 *   并等待前序提交完成；旧代迟到输入直接丢弃。
 */
export class TimelineCoalescer {
  private pending: CoalescedRecord | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushAt = 0;
  private activeEpoch = 0;
  private commitChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly onCommit: (records: readonly CoalescedRecord[]) => Promise<void> | void,
    private readonly options?: {
      readonly windowMs?: number;
      readonly now?: () => number;
    },
  ) {}

  /** 更新当前活跃代际，同时丢弃旧代尚未提交的缓冲。 */
  setEpoch(epoch: number): void {
    if (epoch <= this.activeEpoch) return;
    this.activeEpoch = epoch;
    this.clearTimer();
    this.pending = null;
  }

  /** 换代后的完整历史在同一事务编号，避免逐块重写整个缓存。仅在新代初始边界使用。 */
  seed(inputs: readonly CoalescerInput[]): void {
    if (this.closed || !inputs.length) return;
    this.setEpoch(inputs[0]!.epoch);
    this.enqueueCommit(inputs.map((input) => this.normalize(input)));
  }

  /** 推入一条源增量事件；按合并规则决定立即提交还是窗口内合并。 */
  push(input: CoalescerInput): void {
    if (this.closed) return;
    if (input.epoch < this.activeEpoch) return;
    if (input.epoch > this.activeEpoch) {
      this.activeEpoch = input.epoch;
    }

    const record = this.normalize(input);
    const isImmediateKind =
      record.kind === 'user_message' ||
      record.kind === 'approval_changed' ||
      record.kind === 'question_changed' ||
      record.kind === 'turn_settled' ||
      record.kind === 'system_notice' ||
      record.terminal === true;

    if (isImmediateKind) {
      this.flushSyncAndEnqueue(record);
      return;
    }

    if (this.pending && this.canMerge(this.pending, record)) {
      this.pending = this.merge(this.pending, record);
      return;
    }

    // 切换了标识：先刷出前一条待合并项
    if (this.pending) {
      const prev = this.pending;
      this.pending = null;
      this.clearTimer();
      this.enqueueCommit([prev]);
    }

    const now = this.now();
    const windowMs = this.options?.windowMs ?? DEFAULT_COALESCE_WINDOW_MS;
    if (this.lastFlushAt === 0 || now - this.lastFlushAt >= windowMs) {
      // 首片或距上次刷新已满 60ms 立即提交
      this.enqueueCommit([record]);
      return;
    }

    this.pending = record;
    const remaining = Math.max(1, windowMs - (now - this.lastFlushAt));
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.pending) {
        const flushed = this.pending;
        this.pending = null;
        this.enqueueCommit([flushed]);
      }
    }, remaining);
    this.timer.unref?.();
  }

  /** 强制刷新缓冲并等待全部前序提交完成（终态、异常、停机前调用）。 */
  async flush(): Promise<void> {
    this.clearTimer();
    if (this.pending) {
      const flushed = this.pending;
      this.pending = null;
      this.enqueueCommit([flushed]);
    }
    await this.commitChain;
  }

  /** 停机关闭：刷新剩余缓冲并阻止后续写入。 */
  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
  }

  private flushSyncAndEnqueue(immediate: CoalescedRecord): void {
    this.clearTimer();
    const batch: CoalescedRecord[] = [];
    if (this.pending) {
      batch.push(this.pending);
      this.pending = null;
    }
    batch.push(immediate);
    this.enqueueCommit(batch);
  }

  private enqueueCommit(batch: readonly CoalescedRecord[]): void {
    this.lastFlushAt = this.now();
    // 隔离单次提交异常，防止 commitChain 永久停留在 rejected 状态并阻断后续刷出。
    this.commitChain = this.commitChain
      .catch(() => {})
      .then(async () => {
        try {
          await this.onCommit(batch);
        } catch {
          // 存储失败由 onCommit 侧记录并关闭会话，此处不让队列死链。
        }
      });
  }

  private canMerge(a: CoalescedRecord, b: CoalescedRecord): boolean {
    if (a.sessionId !== b.sessionId || a.epoch !== b.epoch || a.turnId !== b.turnId) return false;
    if (a.kind !== b.kind) return false;
    if (a.kind === 'assistant_delta' || a.kind === 'thinking_delta') {
      return a.messageId === b.messageId && a.blockId === b.blockId;
    }
    if (a.kind === 'tool_call') {
      return Boolean(a.toolCallId && a.toolCallId === b.toolCallId && !a.terminal && !b.terminal);
    }
    return false;
  }

  private merge(a: CoalescedRecord, b: CoalescedRecord): CoalescedRecord {
    if (a.kind === 'tool_call') {
      return {
        ...b,
        createdAt: a.createdAt,
        truncated: Boolean(a.truncated || b.truncated),
      };
    }
    const combined = `${a.text ?? ''}${b.text ?? ''}`;
    const clamped = clampUtf8ByCodePoint(combined, MAX_LOCAL_MESSAGE_BYTES);
    return {
      ...a,
      text: clamped.text,
      truncated: Boolean(a.truncated || b.truncated || clamped.truncated),
    };
  }

  /** 从权威历史同步重建时与实时增量使用相同的裁剪和时间戳规则。 */
  normalize(input: CoalescerInput): CoalescedRecord {
    const isTool = input.kind === 'tool_call';
    const textBudget = isTool ? MAX_LOCAL_TOOL_BYTES : MAX_LOCAL_MESSAGE_BYTES;
    const clampedText =
      input.text !== undefined ? clampUtf8ByCodePoint(input.text, textBudget) : undefined;
    const boundedPayload = boundPayload(
      input.payload,
      isTool ? MAX_LOCAL_TOOL_BYTES : MAX_LOCAL_MESSAGE_BYTES,
    );
    const truncated = Boolean(clampedText?.truncated || boundedPayload.truncated);
    return {
      sessionId: input.sessionId,
      epoch: input.epoch,
      turnId: input.turnId,
      kind: input.kind,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      ...(input.blockId ? { blockId: input.blockId } : {}),
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      ...(clampedText ? { text: clampedText.text } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(boundedPayload.payload ? { payload: boundedPayload.payload } : {}),
      ...(input.terminal !== undefined ? { terminal: input.terminal } : {}),
      createdAt: input.createdAt ?? this.now(),
    };
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private now(): number {
    return this.options?.now ? this.options.now() : Date.now();
  }
}
