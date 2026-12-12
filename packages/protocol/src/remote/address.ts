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
