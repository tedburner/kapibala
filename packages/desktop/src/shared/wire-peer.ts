import { z } from 'zod';
import { LIMITS, encodedBytes } from './contracts.js';

const frameSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('payload'),
      hostInstanceId: z.string(),
      controlEpoch: z.number().int(),
      lane: z.enum(['data', 'control']),
      body: z.unknown(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('close'),
      hostInstanceId: z.string(),
      controlEpoch: z.number().int(),
      reason: z
        .string()
        .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
        .optional(),
    })
    .strict(),
]);

/** 每一跳各自持有的控制身份，旧代次消息直接丢弃。 */
export interface ControlIdentity {
  hostInstanceId: string;
  controlEpoch: number;
}

/** 正文与控制各有独立接收串行链，停止与审批不会排在正文快照后面。 */
export type Lane = 'data' | 'control';

/**
 * 轻量直通 JSON 传输对端（替代已移除的 `BoundedPeer` 熔断器）。
 *
 * 设计取舍：不再对整条通道实施 4 MiB 全局 ACK 窗口与 `ACK_TIMEOUT` 熔断，
 * 避免单个慢端或长时输出把整条控制通道连坐打断为 `CONTROL_CLOSED`；
 * 流量与水位背压统一交由各连接/订阅层的 `TimelineSubscriptionHub` 隔离处理。
 */
export class DirectPeer {
  private readonly chains = { data: Promise.resolve(), control: Promise.resolve() };
  private closed = false;

  constructor(
    private readonly identity: ControlIdentity,
    private readonly post: (frame: string) => void,
    private readonly consume: (body: unknown, lane: Lane) => void | Promise<void>,
    private readonly onClose: (reason: string) => void = () => {},
    private readonly options: { readonly carryCloseReason?: boolean } = {},
  ) {}

  /** 发送一帧逻辑载荷；仅校验单帧硬上限，不等待远端 ACK 窗口。 */
  send(body: unknown, lane: Lane = 'data'): Promise<void> {
    if (this.closed) return Promise.reject(new Error('CONTROL_CLOSED'));
    const frame = JSON.stringify({
      ...this.identity,
      kind: 'payload',
      lane,
      body,
    });
    return this.postFrame(frame, lane);
  }

  /** 发送已预序列化的 JSON 字符串载荷，避免重复序列化。 */
  sendRawBody(serializedBody: string, lane: Lane = 'data'): Promise<void> {
    if (this.closed) return Promise.reject(new Error('CONTROL_CLOSED'));
    const prefix = JSON.stringify({ ...this.identity, kind: 'payload', lane });
    return this.postFrame(`${prefix.slice(0, -1)},"body":${serializedBody}}`, lane);
  }

  private postFrame(frame: string, lane: Lane): Promise<void> {
    const bytes = encodedBytes(frame);
    const maxBytes = lane === 'data' ? LIMITS.frame : LIMITS.controlWindow;
    if (bytes > maxBytes) return Promise.reject(new Error('OUTPUT_CONGESTED'));
    try {
      this.post(frame);
      return Promise.resolve();
    } catch {
      this.close('POST_FAILED');
      return Promise.reject(new Error('POST_FAILED'));
    }
  }

  /** 接收并按通道串行消费载荷；旧代次消息静默丢弃，非法帧关闭通道。 */
  async receive(raw: unknown): Promise<void> {
    if (this.closed) return;
    try {
      if (typeof raw !== 'string' || encodedBytes(raw) > LIMITS.frame) {
        throw new Error('INVALID_FRAME');
      }
      const frame = frameSchema.parse(JSON.parse(raw));
      if (
        frame.hostInstanceId !== this.identity.hostInstanceId ||
        frame.controlEpoch !== this.identity.controlEpoch
      ) {
        return;
      }
      if (frame.kind === 'close') {
        this.close(
          frame.reason && this.options.carryCloseReason ? frame.reason : 'PEER_CLOSED',
          false,
        );
        return;
      }
      const lane = frame.lane;
      this.chains[lane] = this.chains[lane]
        .then(async () => {
          if (this.closed) return;
          await this.consume(frame.body, lane);
        })
        .catch(() => this.close('INVALID_PAYLOAD'));
      await this.chains[lane];
    } catch {
      this.close('INVALID_FRAME');
    }
  }

  /** 无全局 ACK 堆积窗口，固定返回 0 以兼容诊断日志口径。 */
  pendingBytes(_lane: Lane): number {
    return 0;
  }

  /** 幂等关闭通道并向对端发送显式关闭帧。 */
  close(reason = 'CONTROL_CLOSED', notifyPeer = true): void {
    if (this.closed) return;
    this.closed = true;
    if (notifyPeer) {
      try {
        this.post(
          JSON.stringify({
            ...this.identity,
            kind: 'close',
            ...(this.options.carryCloseReason ? { reason } : {}),
          }),
        );
      } catch {
        // 底层端口已销毁时忽略关闭帧投递异常。
      }
    }
    this.onClose(reason);
  }
}
