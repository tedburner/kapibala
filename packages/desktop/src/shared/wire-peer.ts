import { z } from 'zod';
import { LIMITS, encodedBytes } from './contracts.js';

const frameSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('ack'),
      hostInstanceId: z.string(),
      controlEpoch: z.number().int(),
      id: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('payload'),
      id: z.number().int().positive(),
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

/** 按通道独立记账，消费完成才归还额度。满窗只拒绝当前发送，避免慢读者拖垮控制面。 */
export class DirectPeer {
  private readonly chains = { data: Promise.resolve(), control: Promise.resolve() };
  private closed = false;
  private nextId = 0;
  private readonly outstanding = new Map<number, { lane: Lane; bytes: number }>();
  private readonly pending = { data: 0, control: 0 };

  constructor(
    private readonly identity: ControlIdentity,
    private readonly post: (frame: string) => void,
    private readonly consume: (body: unknown, lane: Lane) => void | Promise<void>,
    private readonly onClose: (reason: string) => void = () => {},
    private readonly options: { readonly carryCloseReason?: boolean } = {},
  ) {}

  /** 发送一帧逻辑载荷；无需等到远端完成处理才返回，超限由上游按订阅恢复。 */
  send(body: unknown, lane: Lane = 'data'): Promise<void> {
    if (this.closed) return Promise.reject(new Error('CONTROL_CLOSED'));
    const id = ++this.nextId;
    const frame = JSON.stringify({
      ...this.identity,
      kind: 'payload',
      id,
      lane,
      body,
    });
    return this.postFrame(frame, lane, id);
  }

  /** 发送已预序列化的 JSON 字符串载荷，避免重复序列化。 */
  sendRawBody(serializedBody: string, lane: Lane = 'data'): Promise<void> {
    if (this.closed) return Promise.reject(new Error('CONTROL_CLOSED'));
    const id = ++this.nextId;
    const prefix = JSON.stringify({ ...this.identity, kind: 'payload', id, lane });
    return this.postFrame(`${prefix.slice(0, -1)},"body":${serializedBody}}`, lane, id);
  }

  private postFrame(frame: string, lane: Lane, id: number): Promise<void> {
    const bytes = encodedBytes(frame);
    const maxBytes = lane === 'data' ? LIMITS.frame : LIMITS.controlWindow;
    const budget = lane === 'data' ? LIMITS.dataWindow : LIMITS.controlWindow;
    if (
      bytes > maxBytes ||
      this.pending[lane] + bytes > budget ||
      (this.outstanding.size >= 16384 && lane === 'data')
    )
      return Promise.reject(new Error('OUTPUT_CONGESTED'));
    try {
      this.outstanding.set(id, { lane, bytes });
      this.pending[lane] += bytes;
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
      if (frame.kind === 'ack') {
        const sent = this.outstanding.get(frame.id);
        if (sent) {
          this.outstanding.delete(frame.id);
          this.pending[sent.lane] -= sent.bytes;
        }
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
          if (!this.closed)
            this.post(JSON.stringify({ ...this.identity, kind: 'ack', id: frame.id }));
        })
        .catch(() => this.close('INVALID_PAYLOAD'));
      await this.chains[lane];
    } catch {
      this.close('INVALID_FRAME');
    }
  }

  /** 统计尚未消费的完整帧字节数。 */
  pendingBytes(lane: Lane): number {
    return this.pending[lane];
  }

  /** 幂等关闭通道并向对端发送显式关闭帧。 */
  close(reason = 'CONTROL_CLOSED', notifyPeer = true): void {
    if (this.closed) return;
    this.closed = true;
    this.outstanding.clear();
    this.pending.data = this.pending.control = 0;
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
