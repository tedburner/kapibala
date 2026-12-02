import { promises as dnsPromises } from 'node:dns';
import { isIP } from 'node:net';

/**
 * IP 地址安全与网段归属判定结果。
 */
export interface IpCheckResult {
  /** 是否属于禁止公网直连的私网、回环、元数据或保留网段。 */
  restricted: boolean;
  /** 是否属于本地回环地址（`127.0.0.0/8`、`::1` 或 `::ffff:127.x.x.x`）。 */
  isLoopback: boolean;
  /** 命中受限规则时的脱敏原因分类说明。 */
  reason?: string;
}

/** 可注入的 DNS 批量解析器签名；供 `web_fetch` 单元测试隔离真实公网 DNS。 */
export type DnsLookupFunction = (
  hostname: string,
) => Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>>;

/**
 * 将合法点分十进制 IPv4 字符串转换为 32 位无符号整数。
 */
export function ipv4ToUint32(ip: string): number {
  const parts = ip.split('.').map(Number);
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

/**
 * 将 IPv6 地址展开并规范化为 8 个 16 位无符号整数组成的数组。
 *
 * 支持双冒号缩写展开、IPv4 映射后缀（如 `::ffff:192.168.1.1`、`64:ff9b::127.0.0.1`）及方括号剥除；
 * 非法格式直接抛出异常由上层按 fail-closed 拦截。
 */
export function expandIPv6(ip: string): number[] {
  let clean = ip.toLowerCase();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }

  const v4Match = clean.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Match) {
    const v4Parts = v4Match[2]!.split('.').map(Number);
    if (v4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      throw new Error(`Invalid embedded IPv4 octets in IPv6 address '${ip}'`);
    }
    const hex1 = (((v4Parts[0]! << 8) | v4Parts[1]!) >>> 0).toString(16);
    const hex2 = (((v4Parts[2]! << 8) | v4Parts[3]!) >>> 0).toString(16);
    clean = `${v4Match[1]}${hex1}:${hex2}`;
  }

  const parts = clean.split('::');
  if (parts.length > 2) {
    throw new Error(`Invalid IPv6 address: multiple '::' occurrences in '${ip}'`);
  }

  const parseSide = (segmentText: string): number[] => {
    if (!segmentText) return [];
    return segmentText.split(':').map((h) => {
      if (!/^[0-9a-f]{1,4}$/.test(h)) {
        throw new Error(`Invalid IPv6 hextet '${h}' in '${ip}'`);
      }
      return Number.parseInt(h, 16);
    });
  };

  const left = parseSide(parts[0] ?? '');
  const right = parts.length === 2 ? parseSide(parts[1] ?? '') : [];

  if (parts.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 0) {
      throw new Error(`Invalid IPv6 address: excessive segment count in '${ip}'`);
    }
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  if (left.length !== 8) {
    throw new Error(`Invalid IPv6 address: segment count is not 8 in '${ip}'`);
  }
  return left;
}

/**
 * 校验给定 IPv4 地址是否落入私网、回环、云元数据、CGNAT、测试基准或保留网段（SSRF 零信任拦截清单）。
 */
export function checkIPv4Restricted(ip: string): IpCheckResult {
  const num = ipv4ToUint32(ip);

  // 127.0.0.0/8 回环
  if (num >>> 24 === 127) {
    return { restricted: true, isLoopback: true, reason: 'IPv4 loopback address (127.0.0.0/8)' };
  }

  // 10.0.0.0/8 RFC 1918 私网
  if (num >>> 24 === 10) {
    return { restricted: true, isLoopback: false, reason: 'RFC 1918 private network (10.0.0.0/8)' };
  }

  // 172.16.0.0/12 RFC 1918 私网
  if (num >>> 20 === 0xac1) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'RFC 1918 private network (172.16.0.0/12)',
    };
  }

  // 192.168.0.0/16 RFC 1918 私网
  if (num >>> 16 === 0xc0a8) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'RFC 1918 private network (192.168.0.0/16)',
    };
  }

  // 169.254.0.0/16 链路本地与云元数据端点
  if (num >>> 16 === 0xa9fe) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'RFC 3927 link-local / cloud metadata address (169.254.0.0/16)',
    };
  }

  // 100.64.0.0/10 CGNAT
  if (num >>> 22 === 0x191) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'RFC 6598 shared address space / CGNAT (100.64.0.0/10)',
    };
  }

  // 0.0.0.0/8 未指定/当前网络
  if (num >>> 24 === 0) {
    return { restricted: true, isLoopback: false, reason: 'Current network (0.0.0.0/8)' };
  }

  // 192.0.0.0/24 IETF 协议保留
  if (num >>> 8 === 0xc00000) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'IETF protocol assignments (192.0.0.0/24)',
    };
  }

  // 192.0.2.0/24 TEST-NET-1
  if (num >>> 8 === 0xc00002) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'Documentation TEST-NET-1 (192.0.2.0/24)',
    };
  }

  // 198.18.0.0/15 网络基准测试网段 (198.18.0.0 - 198.19.255.255)
  if (num >>> 17 === 0x6309) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'Benchmarking network (198.18.0.0/15)',
    };
  }

  // 198.51.100.0/24 TEST-NET-2
  if (num >>> 8 === 0xc63364) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'Documentation TEST-NET-2 (198.51.100.0/24)',
    };
  }

  // 203.0.113.0/24 TEST-NET-3
  if (num >>> 8 === 0xcb0071) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'Documentation TEST-NET-3 (203.0.113.0/24)',
    };
  }

  // 224.0.0.0/4 组播
  if (num >>> 28 === 14) {
    return { restricted: true, isLoopback: false, reason: 'Multicast address (224.0.0.0/4)' };
  }

  // 240.0.0.0/4 保留网段及广播
  if (num >>> 28 === 15) {
    return { restricted: true, isLoopback: false, reason: 'Reserved address block (240.0.0.0/4)' };
  }

  return { restricted: false, isLoopback: false };
}

function wordsToIPv4(highWord: number, lowWord: number): string {
  const v4Num = ((highWord << 16) | lowWord) >>> 0;
  return [(v4Num >>> 24) & 0xff, (v4Num >>> 16) & 0xff, (v4Num >>> 8) & 0xff, v4Num & 0xff].join(
    '.',
  );
}

/**
 * 校验给定 IPv6 地址是否属于受限制、私有、回环、NAT64、文档或 IPv4 映射保留网段。
 */
export function checkIPv6Restricted(ip: string): IpCheckResult {
  let words: number[];
  try {
    words = expandIPv6(ip);
  } catch (err: unknown) {
    return {
      restricted: true,
      isLoopback: false,
      reason: `Malformed IPv6 address: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // ::ffff:0:0/96 IPv4 映射地址解包为 IPv4 复核
  const isV4Mapped =
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0xffff;

  if (isV4Mapped) {
    return checkIPv4Restricted(wordsToIPv4(words[6]!, words[7]!));
  }

  // ::ffff:0:0:0/96 RFC 2765 IPv4 翻译 SIIT 地址（纵深防御，阻止借 SIIT 网关穿透私网）
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0xffff &&
    words[5] === 0
  ) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'RFC 2765 IPv4-translated SIIT prefix (::ffff:0:0:0/96)',
    };
  }

  // ::1/128 回环
  const isLoopback =
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0 &&
    words[6] === 0 &&
    words[7] === 1;

  if (isLoopback) {
    return { restricted: true, isLoopback: true, reason: 'IPv6 loopback address (::1/128)' };
  }

  // ::/128 未指定
  if (words.every((w) => w === 0)) {
    return { restricted: true, isLoopback: false, reason: 'IPv6 unspecified address (::/128)' };
  }

  // 已弃用 IPv4 兼容地址 ::w.x.y.z（前 96 位全 0 且非 :: / ::1）一律拦截
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0
  ) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'Deprecated IPv4-compatible IPv6 address (::/96)',
    };
  }

  // 64:ff9b::/96 与 64:ff9b:1::/48 NAT64 转换前缀（防止借 NAT64 绕过私网网关）
  if (
    words[0] === 0x0064 &&
    words[1] === 0xff9b &&
    ((words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) || words[2] === 1)
  ) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'NAT64 translation prefix (64:ff9b::/96)',
    };
  }

  // 2001:0000::/32 RFC 4380 Teredo 隧道网段（可内嵌任意 IPv4 地址，直接拦截）
  if (words[0] === 0x2001 && words[1] === 0x0000) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'RFC 4380 Teredo tunneling prefix (2001:0000::/32)',
    };
  }

  // 2001:db8::/32 文档示例网段
  if (words[0] === 0x2001 && words[1] === 0x0db8) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'IPv6 documentation prefix (2001:db8::/32)',
    };
  }

  // 2002::/16 RFC 3056 6to4 隧道网段（内嵌 IPv4 地址，直接拦截防隧道 SSRF）
  if (words[0] === 0x2002) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'RFC 3056 6to4 tunneling prefix (2002::/16)',
    };
  }

  // fc00::/7 ULA
  if ((words[0]! & 0xfe00) === 0xfc00) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'RFC 4193 Unique Local Address / ULA (fc00::/7)',
    };
  }

  // fe80::/10 链路本地
  if ((words[0]! & 0xffc0) === 0xfe80) {
    return { restricted: true, isLoopback: false, reason: 'Link-local address (fe80::/10)' };
  }

  // fec0::/10 已弃用站点本地地址（RFC 3879）
  if ((words[0]! & 0xffc0) === 0xfec0) {
    return {
      restricted: true,
      isLoopback: false,
      reason: 'Deprecated site-local address (fec0::/10)',
    };
  }

  // ff00::/8 组播
  if ((words[0]! & 0xff00) === 0xff00) {
    return { restricted: true, isLoopback: false, reason: 'Multicast address (ff00::/8)' };
  }

  return { restricted: false, isLoopback: false };
}

/**
 * 校验任意 IP 字符串（IPv4 或 IPv6，支持带方括号的 IPv6 字面量）是否属于受限制网段。
 */
export function checkIpRestricted(ip: string): IpCheckResult {
  const clean = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
  const version = isIP(clean);
  if (version === 4) {
    return checkIPv4Restricted(clean);
  }
  if (version === 6) {
    return checkIPv6Restricted(clean);
  }
  return { restricted: true, isLoopback: false, reason: `Invalid IP format: '${ip}'` };
}

/**
 * 检查主机名是否为本地回环主机名或 IP（`localhost`、`127.0.0.0/8`、`::1`）。
 */
export function isLoopbackHost(hostname: string): boolean {
  const clean = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (clean === 'localhost') return true;
  const ipVer = isIP(clean);
  if (ipVer === 4) {
    return checkIPv4Restricted(clean).isLoopback;
  }
  if (ipVer === 6) {
    return checkIPv6Restricted(clean).isLoopback;
  }
  return false;
}

/**
 * 检查主机名是否命中严格公网模式禁止访问的本地保留域名后缀（`localhost`、`*.localhost`、`local`、`*.local`）。
 */
export function isBlockedPublicHostname(hostname: string): boolean {
  const clean = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!clean) return true;
  if (
    clean === 'localhost' ||
    clean.endsWith('.localhost') ||
    clean === 'local' ||
    clean.endsWith('.local')
  ) {
    return true;
  }
  return false;
}

/**
 * MCP HTTP 端点校验选项。
 */
export interface ValidateEndpointOptions {
  /** 是否允许回环地址使用明文 HTTP 协议（MCP 本地传输默认 `true`）。 */
  allowLoopbackHttp?: boolean;
}

/**
 * 校验并解析 MCP HTTP 传输端点 URL（强制公网 HTTPS、允许显式回环 HTTP、禁止内嵌认证凭据与私网直连）。
 */
export function validateEndpointUrl(
  rawUrl: string,
  options: ValidateEndpointOptions = {},
): { valid: true; url: URL } | { valid: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err: unknown) {
    return {
      valid: false,
      error: `Malformed URL '${rawUrl}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      valid: false,
      error:
        'Security violation: URL embedded username or password credentials are strictly prohibited',
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  const allowLoopbackHttp = options.allowLoopbackHttp !== false;

  if (protocol === 'sse:' || protocol === 'http+sse:' || protocol === 'https+sse:') {
    return {
      valid: false,
      error: `Legacy SSE transport protocol '${protocol}' is not supported; use Streamable HTTP instead`,
    };
  }

  if (protocol !== 'https:' && protocol !== 'http:') {
    return {
      valid: false,
      error: `Unsupported protocol '${protocol}'; only HTTPS (or HTTP for loopback) is permitted`,
    };
  }

  const hostname = parsed.hostname;
  const isLoopback = isLoopbackHost(hostname);

  if (protocol === 'http:') {
    if (!allowLoopbackHttp || !isLoopback) {
      return {
        valid: false,
        error: `Insecure HTTP protocol is strictly prohibited for non-loopback host '${hostname}'; HTTPS is required`,
      };
    }
  }

  const cleanHost = hostname.replace(/^\[|\]$/g, '');
  const ipVer = isIP(cleanHost);
  if (ipVer !== 0) {
    const check = checkIpRestricted(cleanHost);
    if (check.restricted && !isLoopback) {
      return {
        valid: false,
        error: `Security violation: Direct connection to private/restricted IP '${cleanHost}' is blocked (${check.reason})`,
      };
    }
  }

  return { valid: true, url: parsed };
}

/**
 * 校验 `web_fetch` 严格公网只读 URL：
 * - 仅允许 `http:` 与 `https:` 协议；
 * - 拒绝携带 `username` 或 `password` 的 URL；
 * - 严格拦截 `localhost`、`*.localhost`、`*.local` 及全部回环/私网/保留字面量 IP（`allowLoopback = false`）。
 */
export function validatePublicHttpUrl(
  rawUrl: string,
):
  | { valid: true; url: URL }
  | { valid: false; error: string; ssrfBlocked: boolean; hostname?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err: unknown) {
    return {
      valid: false,
      ssrfBlocked: false,
      error: `Invalid URL: ${err instanceof Error ? err.message : 'malformed URL'}`,
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    return {
      valid: false,
      ssrfBlocked: false,
      hostname: parsed.hostname,
      error: `Unsupported URL scheme '${protocol}': only http: and https: are allowed`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      valid: false,
      ssrfBlocked: false,
      hostname: parsed.hostname,
      error: 'URLs containing embedded username or password credentials are prohibited',
    };
  }

  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedPublicHostname(cleanHost)) {
    return {
      valid: false,
      ssrfBlocked: true,
      hostname: cleanHost,
      error: `SSRF blocked: loopback or local hostname '${cleanHost}' is prohibited`,
    };
  }

  if (isIP(cleanHost) !== 0) {
    const check = checkIpRestricted(cleanHost);
    if (check.restricted) {
      return {
        valid: false,
        ssrfBlocked: true,
        hostname: cleanHost,
        error: `SSRF blocked: restricted target IP '${cleanHost}' (${check.reason})`,
      };
    }
  }

  return { valid: true, url: parsed };
}

/**
 * 解析主机名并严格校验全部返回 IP 均不属于私网/元数据/保留网段（当 `isLoopbackAllowed = false` 时同步拒绝回环地址与 `.local`/`localhost`）。
 */
export async function resolveAndValidateHostIps(
  hostname: string,
  isLoopbackAllowed = false,
  customLookup?: DnsLookupFunction,
): Promise<string[]> {
  const cleanHost = hostname.replace(/^\[|\]$/g, '');
  if (!isLoopbackAllowed && isBlockedPublicHostname(cleanHost)) {
    throw new Error(`SSRF blocked: local hostname '${cleanHost}' is not allowed`);
  }

  if (isIP(cleanHost) !== 0) {
    const check = checkIpRestricted(cleanHost);
    if (check.restricted) {
      if (check.isLoopback && isLoopbackAllowed) {
        return [cleanHost];
      }
      throw new Error(`Target IP '${cleanHost}' is blocked by security gateway (${check.reason})`);
    }
    return [cleanHost];
  }

  const lookupFn: DnsLookupFunction =
    customLookup ?? ((host) => dnsPromises.lookup(host, { all: true }));

  let lookupResults: ReadonlyArray<{ readonly address: string; readonly family: number }>;
  try {
    lookupResults = await lookupFn(cleanHost);
  } catch (err: unknown) {
    throw new Error(
      `DNS resolution failed for host '${cleanHost}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!lookupResults || lookupResults.length === 0) {
    throw new Error(`DNS resolution returned empty address list for host '${cleanHost}'`);
  }

  const safeIps: string[] = [];
  for (const item of lookupResults) {
    const check = checkIpRestricted(item.address);
    if (check.restricted) {
      if (check.isLoopback && isLoopbackAllowed) {
        safeIps.push(item.address);
        continue;
      }
      throw new Error(
        `DNS resolution for host '${cleanHost}' resolved to blocked IP '${item.address}' (${check.reason})`,
      );
    }
    safeIps.push(item.address);
  }

  return safeIps;
}
