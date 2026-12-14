/**
 * WebSocket attachment 编解码。
 *
 * 前置约束：attachment 是休眠唤醒后唯一能恢复的逐连接状态，因此必须自包含角色、
 * 阶段、期限与在途标记；项目预算 512 字节（Cloudflare 当前 API 上限 16 KiB，
 * 这里主动收紧，避免把逐帧计数塞进来）。
 *
 * 失败边界：`decodeAttachment` 对任何非字符串、非 JSON、字段不匹配的输入返回 null，
 * 调用方据此关闭该连接；`encodeAttachment` 超过预算时抛错——超限只可能来自编程错误，
 * 静默截断会让唤醒后的状态失真。
 *
 * 设计取舍：键名压到一个字符，用数字表示布尔，牺牲可读性换预算余量；字段语义
 * 写在类型注释里，而不是编码后的字符串里。
 */
import { z } from 'zod';
import type { RelaySlotPhase } from './slots.js';

/** attachment 明文预算（字节）。 */
export const RELAY_ATTACHMENT_MAX_BYTES = 512;

/**
 * 主机连接 attachment。
 *
 * `g` 是注册代际（0 表示尚未注册），`e` 是注册期限（epoch 毫秒，注册成功后清零）。
 */
export interface RelayHostAttachment {
  readonly r: 'host';
  readonly g: number;
  readonly e: number;
}

/**
 * 访问端连接 attachment。
 *
 * `id` 是当前子连接键（访问端首帧到来前是 Worker 生成的临时键），`p` 是槽位阶段，
 * `e` 是阶段期限（已认证阶段为 0，表示不再受期限约束），`f` 是在途标记（1 表示
 * 该子连接还有未确认额度，唤醒时必须关闭让它重连）。
 */
export interface RelayClientAttachment {
  readonly r: 'client';
  readonly id: string;
  readonly p: RelaySlotPhase;
  readonly e: number;
  readonly f: 0 | 1;
  /** 只有新接入、尚未声明标识的连接允许换键。旧格式按已绑定处理。 */
  readonly temporary?: true;
}

/** attachment 联合类型。 */
export type RelayAttachment = RelayHostAttachment | RelayClientAttachment;

const HostSchema = z
  .object({
    r: z.literal('host'),
    g: z.number().int().nonnegative(),
    e: z.number().int().nonnegative(),
  })
  .strict();

const ClientSchema = z
  .object({
    r: z.literal('client'),
    id: z.string().min(1).max(128),
    p: z.enum(['handshake', 'pairing', 'authorized']),
    e: z.number().int().nonnegative(),
    temporary: z.literal(true).optional(),
    f: z.union([z.literal(0), z.literal(1)]),
  })
  .strict();

const AttachmentSchema = z.discriminatedUnion('r', [HostSchema, ClientSchema]);

const encoder = new TextEncoder();

/**
 * 编码 attachment。
 *
 * 失败边界：编码结果超过 512 字节时抛出 `Error`，不返回被截断的内容。
 */
export function encodeAttachment(value: RelayAttachment): string {
  const text = JSON.stringify(value);
  if (attachmentByteLength(text) > RELAY_ATTACHMENT_MAX_BYTES) {
    throw new Error('Relay attachment 超过 512 字节预算');
  }
  return text;
}

/**
 * 解码 attachment。
 *
 * 前置约束：入参是 `deserializeAttachment()` 的原样返回值。
 * 失败边界：任何不匹配都返回 null，不抛错——唤醒期间的坏数据应该让连接被关闭，
 * 而不是让 Durable Object 整体失败。
 */
export function decodeAttachment(raw: unknown): RelayAttachment | null {
  if (typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = AttachmentSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

/** attachment 编码后的 UTF-8 字节数，用于预算断言。 */
export function attachmentByteLength(text: string): number {
  return encoder.encode(text).length;
}

/**
 * 写入主机 attachment。
 *
 * 前置约束：`deadline` 为 0 表示该主机已完成注册、不再受注册期限约束。
 * 失败边界：`serializeAttachment` 抛错说明连接已经不可用，调用方按关闭流程收尾，
 * 这里不吞异常也不重试——重试只会把错误推迟到下一次唤醒。
 */
export function writeHostAttachment(
  socket: RelaySocket | null,
  generation: number,
  deadline: number,
): void {
  socket?.serializeAttachment(encodeAttachment({ r: 'host', g: generation, e: deadline }));
}

/**
 * 写入访问端 attachment。
 *
 * 前置约束：调用方传入的是该连接当前真实的阶段、期限与在途标记；这些值就是
 * 唤醒后恢复槽位的唯一依据，写错会让重连判据失真。
 */
export function writeClientAttachment(
  socket: RelaySocket,
  childId: string,
  phase: RelaySlotPhase,
  deadline: number,
  inflight: 0 | 1,
  temporary?: true,
): void {
  socket.serializeAttachment(
    encodeAttachment({ r: 'client', id: childId, p: phase, e: deadline, f: inflight, temporary }),
  );
}
