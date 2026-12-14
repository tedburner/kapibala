import { z } from 'zod';
import { utf8 } from '../bytes.js';
import { MAX_RECORD_PLAINTEXT } from '../noise/records.js';
import { REMOTE_ERROR_CODES, REMOTE_LIMITS } from './limits.js';

/**
 * 远程应用层信封。
 *
 * 一次逻辑消息分两层：先序列化成 JSON 字节，再按 `RemoteFrame` 切片。
 * 前置约束：
 * - 分片只在 Noise 记录之上做一层，切片本身仍是密文记录的明文；
 * - 收齐全部分片并核对总字节数后才解析 JSON，半份消息绝不进入业务处理。
 *
 * 设计取舍：不在业务 schema 里内置分片字段，避免每个方法各自处理截断；
 * 分片与重组只在这一层出现，方法处理器拿到的永远是完整对象。
 */
const frameId = z.uuid();
// 协商到最小 1 KiB 记录时，4 MiB 快照仍可按最坏转义开销完整拆分。
const MAX_PARTS = 16_384;

/** 一片逻辑消息；`index` 从 0 起严格连续。 */
export const RemoteFrame = z
  .object({
    frameId,
    index: z.number().int().nonnegative(),
    count: z.number().int().positive().max(MAX_PARTS),
    totalBytes: z.number().int().positive(),
    data: z.string().min(1),
  })
  .strict();
export type RemoteFrame = z.infer<typeof RemoteFrame>;

/** 序列化后的逻辑消息分片；单片不超过 `chunkBytes`，且不切断 UTF-8 码点。 */
export function splitFrames(
  message: unknown,
  frameId: string,
  chunkBytes: number = REMOTE_LIMITS.chunkBytes,
  maxRecordBytes = MAX_RECORD_PLAINTEXT,
): RemoteFrame[] {
  const bytes = utf8(JSON.stringify(message));
  // 外层 JSON 会再次转义引号和反斜杠；用最坏两倍长度及最大可能的序号预留信封。
  const n = bytes.length;
  const overhead = utf8(
    JSON.stringify({ frameId, index: n, count: n, totalBytes: n, data: '' }),
  ).length;
  const limit = Math.min(chunkBytes, Math.floor((maxRecordBytes - overhead) / 2));
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('PAYLOAD_TOO_LARGE');
  const parts: string[] = [];
  let index = 0;
  // 先转成中间字节再切片：直接按 JS 字符切会把代理对拆成两个孤立码元。
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  while (index < bytes.length) {
    let end = Math.min(index + limit, bytes.length);
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    if (end === index) throw new Error('PAYLOAD_TOO_LARGE');
    if (parts.length >= MAX_PARTS) throw new Error('PAYLOAD_TOO_LARGE');
    parts.push(decoder.decode(bytes.subarray(index, end)));
    index = end;
  }
  return parts.map((data, position) => ({
    frameId,
    index: position,
    count: parts.length,
    totalBytes: bytes.length,
    data,
  }));
}

/**
 * 分片重组器。
 * 失败边界：乱序、跨帧混用、声明总量超预算或与实收字节不符一律抛错并丢弃暂存；
 *   同一时刻只保留一份在途消息，避免对端用大量半份消息把内存撑爆。
 */
export class FrameAssembler {
  private pending?: { frameId: string; first: RemoteFrame; parts: string[]; bytes: number };

  constructor(private readonly maxBytes = REMOTE_LIMITS.snapshotBytes) {}

  /** 推入一片；返回组装完成的对象，尚未收齐时返回 undefined。 */
  push(raw: unknown): unknown | undefined {
    const parsed = RemoteFrame.safeParse(raw);
    if (!parsed.success || parsed.data.count > parsed.data.totalBytes) {
      this.reset();
      throw new Error('INVALID_REQUEST');
    }
    const frame = parsed.data;
    if (frame.totalBytes > this.maxBytes) {
      this.reset();
      throw new Error('PAYLOAD_TOO_LARGE');
    }
    if (frame.index === 0) {
      if (this.pending) {
        this.reset();
        throw new Error('INVALID_REQUEST');
      }
      this.pending = { frameId: frame.frameId, first: frame, parts: [], bytes: 0 };
    }
    const current = this.pending;
    if (
      !current ||
      frame.frameId !== current.frameId ||
      frame.index !== current.parts.length ||
      frame.count !== current.first.count ||
      frame.totalBytes !== current.first.totalBytes
    ) {
      this.reset();
      throw new Error('INVALID_REQUEST');
    }
    const bytes = utf8(frame.data).length;
    if (current.bytes + bytes > current.first.totalBytes) {
      this.reset();
      throw new Error('PAYLOAD_TOO_LARGE');
    }
    current.parts.push(frame.data);
    current.bytes += bytes;
    if (current.parts.length !== current.first.count) return undefined;
    this.pending = undefined;
    if (current.bytes !== current.first.totalBytes) throw new Error('INVALID_REQUEST');
    return JSON.parse(current.parts.join(''));
  }

  /** 丢弃半份消息；连接关闭或校验失败后由调用方显式清理。 */
  reset(): void {
    this.pending = undefined;
  }
}

const method = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/);

/**
 * 访问端 → 主机的一次业务请求。
 * `id` 由访问端生成，只用于把响应配回请求；去重身份仍以 `operationId` 与服务代际为准。
 */
export const RemoteRequest = z
  .object({
    kind: z.literal('request'),
    id: frameId,
    method,
    params: z.unknown(),
  })
  .strict();
export type RemoteRequest = z.infer<typeof RemoteRequest>;

/** 主机 → 访问端的响应；失败只带固定错误码，不夹带主机侧细节。 */
export const RemoteResponse = z.discriminatedUnion('ok', [
  z
    .object({ kind: z.literal('response'), id: frameId, ok: z.literal(true), result: z.unknown() })
    .strict(),
  z
    .object({
      kind: z.literal('response'),
      id: frameId,
      ok: z.literal(false),
      code: z.enum(REMOTE_ERROR_CODES),
      retryable: z.boolean().optional(),
    })
    .strict(),
]);
export type RemoteResponse = z.infer<typeof RemoteResponse>;

/**
 * 主机 → 访问端的事件。
 * `subscriptionId` 缺省表示连接级通知（如 `service.invalidated`），与任何会话订阅无关。
 */
export const RemoteEvent = z
  .object({
    kind: z.literal('event'),
    method,
    subscriptionId: frameId.nullable(),
    seq: z.number().int().nonnegative().nullable(),
    params: z.unknown(),
  })
  .strict();
export type RemoteEvent = z.infer<typeof RemoteEvent>;

/** 端到端加密心跳探测：在 Noise 记录内传输，不经过未加密控制面。 */
export const RemotePing = z.object({ kind: z.literal('ping'), at: z.number().finite() }).strict();
export type RemotePing = z.infer<typeof RemotePing>;

/** 端到端加密心跳应答：原样回传发送端时间戳，用于重置接收超时。 */
export const RemotePong = z.object({ kind: z.literal('pong'), at: z.number().finite() }).strict();
export type RemotePong = z.infer<typeof RemotePong>;

/** 远程端点允许出现的全部逻辑消息。 */
export const REMOTE_MESSAGE = z.discriminatedUnion('kind', [
  RemoteRequest,
  RemoteResponse,
  RemoteEvent,
  RemotePing,
  RemotePong,
]);
export type RemoteMessage = z.infer<typeof REMOTE_MESSAGE>;
