/** 只接受规范四段十进制私网地址。禁止 DNS 名、八进制、缩写和 URL 分隔符进入明文连接。 */
export function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.');
  if (
    parts.length !== 4 ||
    !parts.every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255)
  )
    return false;
  const [a, b] = parts.map(Number);
  return (
    a === 10 || (a === 192 && b === 168) || (a === 172 && b !== undefined && b >= 16 && b <= 31)
  );
}

/** 仅接收 Tailscale HTTPS 入口对应的 WSS 地址，固定路径，不允许用户信息、参数或重定向目标。 */
export function isTailnetUrl(value: string): boolean {
  return (
    value.length <= 280 &&
    /^wss:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net(?::[1-9]\d{0,4})?\/kapibala$/.test(value) &&
    value
      .slice(6)
      .split('/')[0]!
      .split(':')[0]!
      .split('.')
      .every((part) => part.length <= 63 && !part.startsWith('-') && !part.endsWith('-')) &&
    Number(value.match(/:(\d+)\//)?.[1] ?? 443) <= 65535
  );
}

/** 校验 Relay 路由标识：16–64 位小写字母与数字，与 Relay 服务端协议保持一致。 */
export function isRelayRouteId(value: string): boolean {
  return /^[a-z0-9]{16,64}$/.test(value);
}

/**
 * 校验自部署 Relay 的基础 WSS 地址（不含 `/v1/...` 路径）。
 * 前置约束：只允许 `wss://` 域名，禁止明文、用户信息、查询串、片段与尾部斜杠，
 *   并拒绝 IPv4/localhost，避免被误填成局域网直连地址。
 */
export function isRelayUrl(value: string): boolean {
  if (value.length > 280 || !/^wss:\/\/[a-z0-9.-]+(?::[1-9]\d{0,4})?$/i.test(value)) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== 'wss:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.pathname !== '/'
  )
    return false;
  const host = parsed.hostname.toLowerCase();
  if (
    host.length === 0 ||
    host.length > 253 ||
    host === 'localhost' ||
    host.includes(':') ||
    /^\d+(?:\.\d+)*$/.test(host) ||
    !host.includes('.')
  )
    return false;
  return host
    .split('.')
    .every(
      (part) => /^[a-z0-9-]{1,63}$/.test(part) && !part.startsWith('-') && !part.endsWith('-'),
    );
}

/**
 * 规范化用户输入的 Relay 地址：接受 `https://` 或 `wss://`，去除尾部斜杠并统一为 `wss://<origin>`。
 * 失败边界：非法的协议、路径、查询参数或主机名一律返回 `null`，由调用方拒绝保存。
 */
export function normalizeRelayUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  const candidate = trimmed.startsWith('https://')
    ? `wss://${trimmed.slice('https://'.length)}`
    : trimmed;
  return isRelayUrl(candidate) ? new URL(candidate).origin : null;
}

/** 邀请和重连共用同一地址策略，解析时不让 URL 规范化把不合法的 IPv4 改写成另一个目标。 */
export function isRemoteUrl(value: string): boolean {
  const lan = /^ws:\/\/([0-9.]+):([1-9]\d{0,4})\/kapibala$/.exec(value);
  return lan ? isPrivateIpv4(lan[1]!) && Number(lan[2]) <= 65535 : isTailnetUrl(value);
}

/** 两类邀请互斥。缺少显式端口、重复字段和非法主机均在建立套接字前拒绝。 */
export function pairingAddress(params: URLSearchParams): string {
  const direct = params.get('wss');
  if (direct !== null) {
    if (
      params.has('host') ||
      params.has('port') ||
      params.getAll('wss').length !== 1 ||
      !isTailnetUrl(direct)
    )
      throw new Error('PAIRING_LINK_UNSUPPORTED_HOST');
    return direct;
  }
  const host = params.get('host') ?? '';
  if (!isPrivateIpv4(host) || params.getAll('host').length !== 1)
    throw new Error('PAIRING_LINK_UNSUPPORTED_HOST');
  const url = `ws://${host}:${params.get('port')}/kapibala`;
  if (params.getAll('port').length !== 1 || !isRemoteUrl(url))
    throw new Error('PAIRING_LINK_INVALID');
  return url;
}
