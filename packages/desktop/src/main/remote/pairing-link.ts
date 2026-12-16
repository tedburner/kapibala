import { deviceFingerprint } from '@kiturone/kapibala-protocol/noise';
import { isRelayRouteId, isRelayUrl, pairingAddress } from '@kiturone/kapibala-protocol/remote';
/** 邀请码与主机公钥的固定长度；与协议层的常量保持一致，多一个字节都拒绝。 */
const SECRET_BYTES = 32;
/** 允许粘贴的最大链接长度；超出视为误粘贴而不是超长邀请。 */
const MAX_LINK_LENGTH = 2_048;

/** 解析后的配对链接：包含直连地址与/或自部署 Relay 路由，不含任何 Relay 令牌。 */
export interface PairingInvitation {
  readonly name: string;
  /** 主连接地址：直连优先（LAN 或 Tailscale），纯 Relay 邀请时为 Relay 基础地址。 */
  readonly url: string;
  readonly relayUrl?: string;
  readonly relayRouteId?: string;
  readonly hostStaticKey: Uint8Array;
  readonly code: Uint8Array;
  readonly fingerprint: string;
}

/**
 * 解析 `kapibala://pair` 邀请链接。
 * 前置约束：
 * - 局域网只接受私网 IPv4 字面量，Tailscale 只接受限定的 WSS 地址；
 * - 可选携带 `relay` + `route`（必须成对出现）作为直连失败时的回退或纯中继入口；
 * - 链接绝不承载 `RELAY_TOKEN`：访问端零配置，Relay 只按路由标识转发密文。
 * 失败边界：缺字段、长度不符、地址或路由非法一律抛固定错误码，由设置页显示为「链接无效」，
 *   不尝试从半截链接里推断可用信息。
 * 设计取舍：主机公钥随邀请一起分发（`key`），指纹（`fp`）只用于人眼核对；
 *   公钥是 NK 握手的唯一依据，指纹不参与任何判定。
 */
export function parsePairingLink(raw: string): PairingInvitation {
  const text = raw.trim();
  if (text.length === 0 || text.length > MAX_LINK_LENGTH) throw new Error('PAIRING_LINK_INVALID');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('PAIRING_LINK_INVALID');
  }
  if (url.protocol !== 'kapibala:' || url.hostname !== 'pair')
    throw new Error('PAIRING_LINK_INVALID');
  const relay = parseRelayParams(url.searchParams);
  const hasDirect =
    url.searchParams.has('wss') || url.searchParams.has('host') || url.searchParams.has('port');
  if (!hasDirect && !relay) throw new Error('PAIRING_LINK_UNSUPPORTED_HOST');
  const address = hasDirect ? pairingAddress(url.searchParams) : relay!.relayUrl;
  const key = decodeSecret(singleParam(url.searchParams, 'key', true), 'PAIRING_LINK_INVALID');
  const code = decodeSecret(singleParam(url.searchParams, 'code', true), 'PAIRING_LINK_INVALID');
  const name = sanitizeName(singleParam(url.searchParams, 'name', false));
  singleParam(url.searchParams, 'fp', false);
  return {
    name,
    url: address,
    ...(relay ? relay : {}),
    hostStaticKey: key,
    code,
    // 指纹始终由主机静态公钥派生，防止恶意链接注入伪造的 `fp` 误导人眼核对。
    fingerprint: deviceFingerprint(key),
  };
}

/** 生成邀请链接；共享主机与测试都走这一个格式，避免两端各写一份拼接。 */
export function buildPairingLink(input: {
  tailnetUrl?: string;
  host?: string;
  port?: number;
  relayUrl?: string;
  relayRouteId?: string;
  code: Uint8Array;
  hostStaticKey: Uint8Array;
  fingerprint: string;
  name: string;
}): string {
  const entries: Record<string, string> = {};
  if (input.tailnetUrl) {
    entries.wss = input.tailnetUrl;
  } else if (input.host && input.port) {
    entries.host = input.host;
    entries.port = String(input.port);
  }
  if (input.relayUrl && input.relayRouteId) {
    entries.relay = input.relayUrl;
    entries.route = input.relayRouteId;
  }
  entries.code = Buffer.from(input.code).toString('base64url');
  entries.key = Buffer.from(input.hostStaticKey).toString('base64url');
  entries.fp = input.fingerprint;
  entries.name = input.name;
  const params = new URLSearchParams(entries);
  return `kapibala://pair?${params.toString()}`;
}

function parseRelayParams(
  params: URLSearchParams,
): { readonly relayUrl: string; readonly relayRouteId: string } | undefined {
  const relayAll = params.getAll('relay');
  const routeAll = params.getAll('route');
  if (relayAll.length === 0 && routeAll.length === 0) return undefined;
  if (relayAll.length !== 1 || routeAll.length !== 1) throw new Error('PAIRING_LINK_INVALID');
  const relayUrl = relayAll[0] ?? '';
  const relayRouteId = routeAll[0] ?? '';
  if (!isRelayUrl(relayUrl)) throw new Error('PAIRING_LINK_UNSUPPORTED_HOST');
  if (!isRelayRouteId(relayRouteId)) throw new Error('PAIRING_LINK_INVALID');
  return { relayUrl, relayRouteId };
}

function singleParam(params: URLSearchParams, name: string, required: boolean): string | null {
  const values = params.getAll(name);
  if (values.length > 1) throw new Error('PAIRING_LINK_INVALID');
  if (required && values.length !== 1) throw new Error('PAIRING_LINK_INVALID');
  return values[0] ?? null;
}

function decodeSecret(value: string | null, code: string): Uint8Array {
  if (!value) throw new Error(code);
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== SECRET_BYTES) throw new Error(code);
  return new Uint8Array(bytes);
}

/** 主机名只用于窗口标题与列表展示：去控制字符并按协议上限截断。 */
function sanitizeName(name: string | null): string {
  const trimmed = (name ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return trimmed.length > 0 ? trimmed.slice(0, 120) : 'Kapibala';
}
