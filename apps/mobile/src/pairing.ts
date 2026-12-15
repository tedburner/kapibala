import { deviceFingerprint } from '@kiturone/kapibala-protocol/noise';
import { pairingAddress } from '@kiturone/kapibala-protocol/remote';
/** 移动端解析出的主机连接参数；与桌面邀请链接同构，但密钥与地址分别校验。 */
export interface PairingTarget {
  readonly name: string;
  readonly url: string;
  readonly hostStaticKey: Uint8Array;
  readonly invitationCode: Uint8Array;
  /** 供人眼核对的主机公钥指纹。 */
  readonly fingerprint: string;
}

const SECRET_BYTES = 32;

/**
 * 解析 `kapibala://pair` 邀请链接。
 * 前置约束：局域网只接受私网 IPv4 字面量，跨网邀请只接受限定的 Tailscale WSS 地址。
 * 失败边界：字段缺失、长度不符、地址非私网都抛固定错误码，界面显示为「链接无效」。
 */
export function parsePairingLink(raw: string): PairingTarget {
  const text = raw.trim();
  if (text.length === 0 || text.length > 2_048) throw new Error('PAIRING_LINK_INVALID');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('PAIRING_LINK_INVALID');
  }
  if (url.protocol !== 'kapibala:' || url.hostname !== 'pair')
    throw new Error('PAIRING_LINK_INVALID');
  const address = pairingAddress(url.searchParams);
  const hostStaticKey = decodeSecret(singleParam(url.searchParams, 'key', true));
  const invitationCode = decodeSecret(singleParam(url.searchParams, 'code', true));
  const name = sanitizeName(singleParam(url.searchParams, 'name', false));
  singleParam(url.searchParams, 'fp', false);
  return {
    name,
    url: address,
    hostStaticKey,
    invitationCode,
    // 指纹始终由主机静态公钥派生，不信任链接里附带的 `fp` 展示参数。
    fingerprint: deviceFingerprint(hostStaticKey),
  };
}

function singleParam(params: URLSearchParams, name: string, required: boolean): string | null {
  const values = params.getAll(name);
  if (values.length > 1) throw new Error('PAIRING_LINK_INVALID');
  if (required && values.length !== 1) throw new Error('PAIRING_LINK_INVALID');
  return values[0] ?? null;
}

function decodeSecret(value: string | null): Uint8Array {
  if (!value) throw new Error('PAIRING_LINK_INVALID');
  const bytes = base64UrlDecode(value);
  if (bytes.length !== SECRET_BYTES) throw new Error('PAIRING_LINK_INVALID');
  return bytes;
}

/**
 * base64url 解码。
 * 前置约束：Hermes 没有 `atob`/`Buffer`，这里实现一个只处理无填充 base64url 的纯函数版本。
 */
export function base64UrlDecode(value: string): Uint8Array {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const clean = value.replace(/=+$/, '');
  const out = new Uint8Array(Math.floor((clean.length * 6) / 8));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (const char of clean) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new Error('PAIRING_LINK_INVALID');
    buffer = (buffer << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index] = (buffer >> bits) & 0xff;
      index += 1;
    }
  }
  return out.subarray(0, index);
}

/** 与解码对称的编码；用于把主机公钥写进本地配对记录。 */
export function base64UrlEncode(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      out += alphabet[(buffer >> bits) & 0x3f];
    }
  }
  if (bits > 0) out += alphabet[(buffer << (6 - bits)) & 0x3f];
  return out;
}

function sanitizeName(name: string | null): string {
  const trimmed = (name ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return trimmed.length > 0 ? trimmed.slice(0, 120) : 'Kapibala';
}
