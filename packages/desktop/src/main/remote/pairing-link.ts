import { isPrivateIpv4 } from './addresses.js';

/** 邀请码与主机公钥的固定长度；与协议层的常量保持一致，多一个字节都拒绝。 */
const SECRET_BYTES = 32;
/** 允许粘贴的最大链接长度；超出视为误粘贴而不是超长邀请。 */
const MAX_LINK_LENGTH = 2_048;

/** 解析后的配对链接：连接地址由固定的主机与端口拼出，不接受链接里自带的任意 URL。 */
export interface PairingInvitation {
  readonly name: string;
  readonly url: string;
  readonly hostStaticKey: Uint8Array;
  readonly code: Uint8Array;
  readonly fingerprint: string;
}

/**
 * 解析 `kapibala://pair` 邀请链接。
 * 前置约束：主机地址必须是 RFC1918 IPv4 字面量，端口必须显式给出——
 *   首版直连只覆盖局域网，接受主机名或公网地址等于把「私网可达」这条边界交给对端决定。
 * 失败边界：缺字段、长度不符、地址或端口非法一律抛固定错误码，由设置页显示为「链接无效」，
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
  const host = url.searchParams.get('host') ?? '';
  const port = Number(url.searchParams.get('port'));
  const key = decodeSecret(url.searchParams.get('key'), 'PAIRING_LINK_INVALID');
  const code = decodeSecret(url.searchParams.get('code'), 'PAIRING_LINK_INVALID');
  if (!isPrivateIpv4(host)) throw new Error('PAIRING_LINK_UNSUPPORTED_HOST');
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('PAIRING_LINK_INVALID');
  const name = sanitizeName(url.searchParams.get('name'));
  return {
    name,
    url: `ws://${host}:${port}/kapibala`,
    hostStaticKey: key,
    code,
    fingerprint: (url.searchParams.get('fp') ?? '').slice(0, 64),
  };
}

/** 生成邀请链接；共享主机与测试都走这一个格式，避免两端各写一份拼接。 */
export function buildPairingLink(input: {
  host: string;
  port: number;
  code: Uint8Array;
  hostStaticKey: Uint8Array;
  fingerprint: string;
  name: string;
}): string {
  const params = new URLSearchParams({
    host: input.host,
    port: String(input.port),
    code: Buffer.from(input.code).toString('base64url'),
    key: Buffer.from(input.hostStaticKey).toString('base64url'),
    fp: input.fingerprint,
    name: input.name,
  });
  return `kapibala://pair?${params.toString()}`;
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
