import { z } from 'zod';
import { LIMITS, encodedBytes } from './contracts.js';
import { BoundedPeer, type ControlIdentity, type Lane } from './transport.js';

const envelopeSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('request'),
      requestId: z.string().min(1).max(64),
      body: z.unknown(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reply'),
      requestId: z.string().min(1).max(64),
      ok: z.boolean(),
      result: z.unknown().optional(),
      code: z
        .string()
        .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('event'),
      body: z.unknown(),
    })
    .strict(),
]);

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** 端口通道的两端业务体 schema；由调用方按各自的 IPC 契约提供，通道本身不认识具体方法。 */
export interface PortChannelSchemas<TRequest, TEvent> {
  request: z.ZodType<TRequest>;
  event: z.ZodType<TEvent>;
}

/**
 * 端口通道的宿主回调。
 * 前置约束：onRequest 抛出的错误只以固定错误码回送，异常文字、堆栈与路径不得跨端口传递。
 * 失败边界：onEvent 抛错只关闭通道，不向对端回送任何内容。
 */
export interface PortChannelHandlers<TRequest, TEvent> {
  /** 缺省表示本端只发起请求、不受理请求；对端发来的请求按非法载荷关闭通道。 */
  onRequest?(body: TRequest, lane: Lane): unknown | Promise<unknown>;
  onEvent?(body: TEvent, lane: Lane): void | Promise<void>;
  onClose(reason: string): void;
}

export interface PortChannelOptions {
  /** 请求等待回复的时限；审批与运行回执类调用可用更长时限。 */
  requestTimeoutMs?: number;
}

/**
 * 从处理异常提取可跨端口传递的固定错误码。
 * 前置约束：只有 `code` 或消息前缀形如大写常量时才原样透出，其余一律归为 INTERNAL_ERROR。
 */
export function portChannelErrorCode(error: unknown): string {
  const candidate = error as { code?: unknown; message?: unknown } | undefined;
  const pattern = /^[A-Z][A-Z0-9_]{0,63}$/;
  if (typeof candidate?.code === 'string' && pattern.test(candidate.code)) return candidate.code;
  if (typeof candidate?.message === 'string') {
    const prefix = candidate.message.split(':')[0]?.trim() ?? '';
    if (pattern.test(prefix)) return prefix;
  }
  return 'INTERNAL_ERROR';
}

/**
 * 建立在 `BoundedPeer` 之上的命名请求/回复/事件通道。
 * 前置约束：身份为当前服务代际；两端必须使用同一组业务体 schema；postMessage 自身没有背压，额度由 ACK 释放。
 * 失败边界：非法信封、未知字段或业务体不通过校验即关闭通道；单条回复超过帧预算时改回 SNAPSHOT_TOO_LARGE。
 * 设计取舍：与本地控制 RPC 分离——本地契约绑定渲染层方法表，本通道只提供信封与相关性，方法白名单由各端口自行掌握。
 */
export class PortChannel<TRequest, TEvent = never> {
  readonly peer: BoundedPeer;
  private readonly pending = new Map<string, Pending>();
  private inFlight = 0;
  private closed = false;
  constructor(
    identity: ControlIdentity,
    post: (frame: string) => void,
    private readonly schemas: PortChannelSchemas<TRequest, TEvent>,
    private readonly handlers: PortChannelHandlers<TRequest, TEvent>,
    private readonly options: PortChannelOptions = {},
  ) {
    this.peer = new BoundedPeer(
      identity,
      post,
      (body, lane) => this.receive(body, lane),
      (reason) => {
        this.closed = true;
        for (const item of this.pending.values()) {
          clearTimeout(item.timer);
          item.reject(new Error(reason));
        }
        this.pending.clear();
        handlers.onClose(reason);
      },
      // 远程端口两端都需要知道对方为何关闭，以便区分服务换代与传输故障。
      { carryCloseReason: true },
    );
  }

  /**
   * 向对端发起一次请求并等待回复。
   * 失败边界：在途请求到达上限立即拒绝；对端返回错误码时以该码为 message 的 Error 拒绝。
   */
  request(body: TRequest, lane: Lane = 'data'): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('CONTROL_CLOSED'));
    if (this.pending.size >= LIMITS.requests) return Promise.reject(new Error('REQUEST_LIMIT'));
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('REQUEST_TIMEOUT'));
      }, this.options.requestTimeoutMs ?? LIMITS.requestTimeout);
      this.pending.set(requestId, { resolve, reject, timer });
      void this.peer
        .send({ kind: 'request', requestId, body: this.schemas.request.parse(body) }, lane)
        .catch((error) => {
          const item = this.pending.get(requestId);
          if (item) {
            clearTimeout(item.timer);
            this.pending.delete(requestId);
            reject(error instanceof Error ? error : new Error('CONTROL_CLOSED'));
          }
        });
    });
  }

  /** 向对端推送一条事件；没有回复，投递失败只表现为通道关闭。 */
  emit(body: TEvent, lane: Lane = 'data'): Promise<void> {
    return this.peer.send({ kind: 'event', body: this.schemas.event.parse(body) }, lane);
  }

  /** 主动结束通道；幂等，向对端发送同代次的关闭帧。 */
  close(reason = 'CONTROL_CLOSED'): void {
    this.peer.close(reason);
  }

  private async receive(body: unknown, lane: Lane): Promise<void> {
    const envelope = envelopeSchema.parse(body);
    if (envelope.kind === 'reply') {
      const item = this.pending.get(envelope.requestId);
      if (!item) return;
      this.pending.delete(envelope.requestId);
      clearTimeout(item.timer);
      if (!envelope.ok) item.reject(new Error(envelope.code ?? 'INTERNAL_ERROR'));
      else item.resolve(envelope.result);
      return;
    }
    if (envelope.kind === 'event') {
      if (!this.handlers.onEvent) throw new Error('INVALID_PAYLOAD');
      await this.handlers.onEvent(this.schemas.event.parse(envelope.body), lane);
      return;
    }
    if (!this.handlers.onRequest) throw new Error('INVALID_PAYLOAD');
    if (this.inFlight >= LIMITS.requests) {
      await this.peer.send(
        {
          kind: 'reply',
          requestId: envelope.requestId,
          ok: false,
          code: 'REQUEST_LIMIT',
        },
        lane,
      );
      return;
    }
    this.inFlight++;
    // 接收 ACK 只表示已校验并进入有界处理；业务处理不占住接收链。
    void (async () => {
      let reply: unknown;
      try {
        reply = {
          kind: 'reply',
          requestId: envelope.requestId,
          ok: true,
          result: await this.handlers.onRequest!(this.schemas.request.parse(envelope.body), lane),
        };
      } catch (error) {
        reply = {
          kind: 'reply',
          requestId: envelope.requestId,
          ok: false,
          code: portChannelErrorCode(error),
        };
      }
      let serialized = JSON.stringify(reply);
      const maxReplyBytes = (lane === 'data' ? LIMITS.frame : LIMITS.controlWindow) - 512;
      if (encodedBytes(serialized) > maxReplyBytes)
        serialized = JSON.stringify({
          kind: 'reply',
          requestId: envelope.requestId,
          ok: false,
          code: 'SNAPSHOT_TOO_LARGE',
        });
      await this.peer.sendRawBody(serialized, lane);
    })()
      .catch(() => this.peer.close('OUTPUT_CONGESTED'))
      .finally(() => {
        this.inFlight--;
      });
  }
}
