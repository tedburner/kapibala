/**
 * 转发层的固定响应与关闭码。
 *
 * 前置约束：所有面向端点和运维的响应只能是固定形状，不得带路由原文、来源地址、
 * 环境名或异常栈；关闭码只用于表达「是否应该重连」。
 *
 * 设计取舍：错误体只给固定短码（`BAD_REQUEST`、`BUSY` 之类），原因靠码本身传达，
 * 细节留给部署方在 Worker 侧看聚合计数，避免外部用不同响应探测路由状态。
 */
import { RELAY_FRAME, RELAY_MAX_FRAME, type RelayFrame } from '@kiturone/kapibala-protocol/relay';

/** 策略性关闭：端点应重连或提示用户。 */
export const RELAY_CLOSE_POLICY = 1008;
/** 正常关闭：一端主动离开。 */
export const RELAY_CLOSE_NORMAL = 1000;
/** 内部状态丢失，连接不可继续使用。 */
export const RELAY_CLOSE_STATE_LOST = 1011;
/** 只接受文本帧。 */
export const RELAY_CLOSE_UNSUPPORTED = 1003;
/** 单帧超限。 */
export const RELAY_CLOSE_TOO_LARGE = 1009;

/** 统一 JSON 响应：关闭缓存，避免中间层缓存健康检查或错误体。 */
export function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

/** 固定错误码响应，`code` 只允许出现的取值见各调用点。 */
export function errorResponse(status: number, code: string): Response {
  return jsonResponse({ error: code }, status);
}

/**
 * 101 切换协议响应。
 *
 * 前置约束：只能在 Workers 运行时使用——`webSocket` 是运行时扩展字段，
 * Node 的 `Response` 构造器会直接拒绝 101 状态码。
 */
export function upgradeResponse(client: RelaySocket): Response {
  const init = { status: 101, webSocket: client } as unknown as ResponseInit;
  return new Response(null, init);
}

/** 读帧结果：失败时带上应使用的关闭码与短标签，调用方无需重复判断。 */
export type FrameReadResult =
  | { readonly ok: true; readonly frame: RelayFrame }
  | { readonly ok: false; readonly closeCode: number; readonly label: string };

/**
 * 读取一帧 Relay 转发帧。
 *
 * 前置约束：只接受文本帧；二进制帧、超过 64 KiB 的帧、非法 JSON 与不符合
 * `RELAY_FRAME` 的字段一律视为违规。
 * 失败边界：从不抛错，违规以 `ok: false` 返回——解析失败不能冒泡到 Workers 运行时，
 * 否则同路由的其它子连接会被一起打断。
 */
export function readRelayFrame(message: string | ArrayBuffer): FrameReadResult {
  if (typeof message !== 'string') {
    return { ok: false, closeCode: RELAY_CLOSE_UNSUPPORTED, label: 'TEXT_ONLY' };
  }
  if (
    message.length > RELAY_MAX_FRAME ||
    new TextEncoder().encode(message).length > RELAY_MAX_FRAME
  ) {
    return { ok: false, closeCode: RELAY_CLOSE_TOO_LARGE, label: 'FRAME_TOO_LARGE' };
  }
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    return { ok: false, closeCode: RELAY_CLOSE_POLICY, label: 'BAD_FRAME' };
  }
  const parsed = RELAY_FRAME.safeParse(value);
  if (!parsed.success) return { ok: false, closeCode: RELAY_CLOSE_POLICY, label: 'BAD_FRAME' };
  return { ok: true, frame: parsed.data };
}
