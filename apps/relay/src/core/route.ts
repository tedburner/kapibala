/**
 * 路由标识与路由键。
 *
 * 前置约束：`routeId` 是端点自行生成的高熵标识（16–64 位小写字母与数字），
 * Durable Object 的实例键必须是它的 SHA-256 摘要，日志、错误响应和异常信息里
 * 一律不得出现原文。
 *
 * 失败边界：摘要计算依赖 Web Crypto（Worker 与 Node 20 都提供），不依赖 `node:crypto`；
 * 入参非法时 `parseRelayPath` 返回 null，由调用方给出统一的 404，避免用不同状态码
 * 帮助探测路由是否存在。
 */
/** 路由标识形状：小写字母与数字，长度 16–64。 */
export const RELAY_ROUTE_ID_PATTERN = /^[a-z0-9]{16,64}$/;

/** Worker 与 Durable Object 之间用请求头传递连接用途，避免把路由原文再传一遍。 */
export const RELAY_KIND_HEADER = 'x-relay-kind';

/** 连接用途：`host` 是主机注册入口，`client` 是访问端接入入口。 */
export type RelayConnectionKind = 'host' | 'client';

const PATH_PATTERN = /^\/v1\/(host|connect)\/([a-z0-9]+)$/;

const KIND_BY_SEGMENT: Record<string, RelayConnectionKind> = {
  host: 'host',
  connect: 'client',
};

/**
 * 解析 Relay 接入路径。
 *
 * 前置约束：只接受单段路由标识，多余路径段、查询串与小写以外的字符都视为非法。
 * 失败边界：返回 null 时不区分「格式不对」与「路由不存在」，调用方统一回 404。
 */
export function parseRelayPath(
  pathname: string,
): { kind: RelayConnectionKind; routeId: string } | null {
  const matched = PATH_PATTERN.exec(pathname);
  if (!matched) return null;
  const [, segment, routeId] = matched;
  if (!RELAY_ROUTE_ID_PATTERN.test(routeId)) return null;
  return { kind: KIND_BY_SEGMENT[segment], routeId };
}

const encoder = new TextEncoder();

/**
 * 计算路由键：`routeId` 的 SHA-256 十六进制摘要。
 *
 * 设计取舍：摘要同时充当 Durable Object 实例名，因此持有摘要就等于定位路由，
 * 但无法由摘要反推原文，日志里可以安全出现摘要而不会泄露接入地址。
 */
export async function deriveRouteKey(routeId: string): Promise<string> {
  return toHex(await digest(routeId));
}

/**
 * 计算来源键：来源地址的 SHA-256 摘要前 16 位。
 *
 * 前置约束：入参是 Cloudflare 提供的来源地址，缺失时调用方传空串。
 * 设计取舍：限流表只需要稳定键，不需要地址本身；用摘要可以在内存与日志里
 * 避免保留可识别的地址。
 */
export async function deriveSourceKey(address: string): Promise<string> {
  const normalized = address.trim().toLowerCase();
  const source = normalized.length > 0 ? normalized : 'unknown';
  return toHex(await digest(source), 8);
}

async function digest(value: string): Promise<ArrayBuffer> {
  return await crypto.subtle.digest('SHA-256', encoder.encode(value));
}

function toHex(buffer: ArrayBuffer, bytes?: number): string {
  const view = new Uint8Array(buffer);
  const length = bytes === undefined ? view.length : Math.min(bytes, view.length);
  let hex = '';
  for (let index = 0; index < length; index += 1) hex += view[index].toString(16).padStart(2, '0');
  return hex;
}
