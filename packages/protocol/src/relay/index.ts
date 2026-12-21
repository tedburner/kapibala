import { z } from 'zod';

/**
 * Relay 转发协议 v1。
 *
 * 前置约束：
 * - Worker 只转发密文，永不持有端点密钥，也不解析 Noise 记录内容；
 * - `routeId` 是高熵随机标识的摘要，注册密钥只在主机首帧提交，永不出现在访问端。
 *
 * 设计取舍：控制帧与数据帧共用一条主机 WebSocket，按 `childId` 区分转发方向；
 * 这样休眠唤醒后只需从每个 WebSocket 的 attachment 恢复槽位与期限，不需要额外状态存储。
 */
export const RELAY_CONTRACT_VERSION = 1;
/** 单帧完整转发上限；高于 Noise 记录帧上限，留出信封余量。 */
export const RELAY_MAX_FRAME = 64 * 1024;
/** 每条子连接最多未确认转发字节。 */
export const RELAY_MAX_PENDING_BYTES = 1024 * 1024;
/** 每条子连接最多待转发帧。 */
export const RELAY_MAX_PENDING_FRAMES = 64;
/** 批量确认阈值：每 8 帧或 128 KiB 确认一次，低流量尾部最迟 100 毫秒。 */
export const RELAY_ACK_FRAMES = 8;
export const RELAY_ACK_BYTES = 128 * 1024;
export const RELAY_ACK_DELAY_MS = 100;

const routeId = z.string().regex(/^[a-z0-9]{16,64}$/);
const childId = z.uuid();
const opaque = z.string().min(1).max(RELAY_MAX_FRAME);

/** 主机 → Worker：首帧注册；`token` 是部署方配置的注册密钥。 */
export const RelayRegister = z
  .object({
    t: z.literal('register'),
    v: z.literal(1),
    routeId,
    token: z.string().min(1).max(512),
  })
  .strict();

/** Worker 仅在校验注册密钥且保存注册代际后确认，拒绝时只关闭连接。 */
export const RelayRegistered = z.object({ t: z.literal('registered'), v: z.literal(1) }).strict();

/** 主机 → Worker：上报某条子连接的阶段，决定它占用握手槽、待确认槽还是已认证槽。 */
export const RelayPhase = z
  .object({
    t: z.literal('phase'),
    childId,
    phase: z.enum(['handshake', 'pairing', 'authorized']),
  })
  .strict();

/** 双向：一段 base64 转发载荷；Worker 不解密，只按子连接与方向计数。 */
export const RelayData = z
  .object({
    t: z.literal('data'),
    childId,
    /** `h` 主机到访问端，`c` 访问端到主机；方向只用于流控归属。 */
    d: z.enum(['h', 'c']),
    payload: opaque,
  })
  .strict();

/** 双向：关闭一条子连接；原因码只放固定枚举。 */
export const RelayClose = z
  .object({
    t: z.literal('close'),
    childId,
    reason: z.enum([
      'HOST_GONE',
      'HOST_REJECTED',
      'CLIENT_GONE',
      'SLOT_EXHAUSTED',
      'TIMEOUT',
      'BACKPRESSURE',
      'ROUTE_RESET',
      'WORKER_RESTART',
    ]),
  })
  .strict();

/** 访问端 → Worker：批量流控确认，只释放额度，不表达业务是否受理。 */
export const RelayCredit = z
  .object({
    t: z.literal('credit'),
    childId,
    bytes: z.number().int().nonnegative().max(RELAY_MAX_PENDING_BYTES),
    frames: z.number().int().nonnegative().max(RELAY_MAX_PENDING_FRAMES),
  })
  .strict();

/** 主机 → Worker：Worker 侧主动关闭子连接后的收尾确认，避免重复清理。 */
export const RelayPing = z.object({ t: z.literal('ping'), at: z.number() }).strict();
export const RelayPong = z.object({ t: z.literal('pong'), at: z.number() }).strict();

export const RELAY_FRAME = z.discriminatedUnion('t', [
  RelayRegister,
  RelayRegistered,
  RelayPhase,
  RelayData,
  RelayClose,
  RelayCredit,
  RelayPing,
  RelayPong,
]);
export type RelayFrame = z.infer<typeof RELAY_FRAME>;

/** 路由槽位与期限：每个路由最多 2 个握手、1 个待确认、8 个已认证。 */
export const RELAY_SLOTS = Object.freeze({ handshake: 2, pairing: 1, authorized: 8 });
/** 主机注册与端点握手各自的期限。 */
export const RELAY_REGISTER_MS = 10_000;
export const RELAY_HANDSHAKE_MS = 10_000;
/** 未注册连接到期回收窗口：无数据且未注册的连接不再延长。 */
export const RELAY_IDLE_TTL_MS = 60_000;

export { MAX_RELAY_CHUNK_BYTES, RelaySendWindow } from './window.js';
