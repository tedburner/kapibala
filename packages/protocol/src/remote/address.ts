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
    host.endsWith('.localhost') ||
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

/** 邀请链接解析出的三线路候选地址集合；至少包含一条有效线路。 */
export interface PairingRoutes {
  readonly lan?: string;
  readonly tailscale?: string;
  readonly relay?: {
    readonly url: string;
    readonly routeId: string;
  };
}

function singleOptionalParam(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  if (values.length > 1) throw new Error('PAIRING_LINK_INVALID');
  return values[0] ?? null;
}

/**
 * 解析邀请链接中的三线路地址集合，同时兼容 `v=2` 多线路与无版本旧邀请。
 *
 * 前置约束：
 * - `v=2`：`host + port`、`wss`、`relay + route` 三组独立可选，至少一组完整有效；
 * - 无版本旧邀请：沿用原互斥直连规则，同时支持纯 Relay 邀请；
 * - 严禁携带 Relay 注册令牌（`token`）或未知版本号；重复字段与不完整组一律拒绝。
 */
export function parsePairingRoutes(params: URLSearchParams): PairingRoutes {
  if (params.has('token') || params.has('relayToken')) {
    throw new Error('PAIRING_LINK_INVALID');
  }
  const version = singleOptionalParam(params, 'v');
  if (version !== null && version !== '2') {
    throw new Error('PAIRING_LINK_UNSUPPORTED_VERSION');
  }

  const host = singleOptionalParam(params, 'host');
  const port = singleOptionalParam(params, 'port');
  const wss = singleOptionalParam(params, 'wss');
  const relay = singleOptionalParam(params, 'relay');
  const route = singleOptionalParam(params, 'route');

  const hasLanPart = host !== null || port !== null;
  const hasRelayPart = relay !== null || route !== null;

  // 旧邀请（无 v 参数）保持 LAN 与 Tailscale 互斥，防歧义。
  if (version === null && hasLanPart && wss !== null) {
    throw new Error('PAIRING_LINK_UNSUPPORTED_HOST');
  }

  let lan: string | undefined;
  if (hasLanPart) {
    if (host === null || port === null) throw new Error('PAIRING_LINK_INVALID');
    if (!isPrivateIpv4(host)) throw new Error('PAIRING_LINK_UNSUPPORTED_HOST');
    const url = `ws://${host}:${port}/kapibala`;
    if (!isRemoteUrl(url)) throw new Error('PAIRING_LINK_INVALID');
    lan = url;
  }

  let tailscale: string | undefined;
  if (wss !== null) {
    if (!isTailnetUrl(wss)) throw new Error('PAIRING_LINK_UNSUPPORTED_HOST');
    tailscale = wss;
  }

  let relayRoute: { readonly url: string; readonly routeId: string } | undefined;
  if (hasRelayPart) {
    if (relay === null || route === null) throw new Error('PAIRING_LINK_INVALID');
    const normalized = normalizeRelayUrl(relay);
    if (!normalized || !isRelayRouteId(route)) throw new Error('PAIRING_LINK_INVALID');
    relayRoute = { url: normalized, routeId: route };
  }

  if (!lan && !tailscale && !relayRoute) {
    throw new Error('PAIRING_LINK_INVALID');
  }
  return {
    ...(lan ? { lan } : {}),
    ...(tailscale ? { tailscale } : {}),
    ...(relayRoute ? { relay: relayRoute } : {}),
  };
}

/**
 * 生成 `v=2` 三线路 `kapibala://pair` 邀请链接。
 * 前置约束：至少提供一条已通过校验的线路；严禁传入 Relay 注册密钥。
 */
export function formatPairingLinkV2(input: {
  readonly routes: PairingRoutes;
  readonly keyBase64Url: string;
  readonly codeBase64Url: string;
  readonly name?: string;
  readonly fingerprint?: string;
}): string {
  const url = new URL('kapibala://pair');
  url.searchParams.set('v', '2');
  let routeCount = 0;
  if (input.routes.lan) {
    const match = /^ws:\/\/([0-9.]+):([1-9]\d{0,4})\/kapibala$/.exec(input.routes.lan);
    if (!match || !isPrivateIpv4(match[1]!) || Number(match[2]) > 65535) {
      throw new Error('PAIRING_LINK_UNSUPPORTED_HOST');
    }
    url.searchParams.set('host', match[1]!);
    url.searchParams.set('port', match[2]!);
    routeCount += 1;
  }
  if (input.routes.tailscale) {
    if (!isTailnetUrl(input.routes.tailscale)) throw new Error('PAIRING_LINK_UNSUPPORTED_HOST');
    url.searchParams.set('wss', input.routes.tailscale);
    routeCount += 1;
  }
  if (input.routes.relay) {
    const normalized = normalizeRelayUrl(input.routes.relay.url);
    if (!normalized || !isRelayRouteId(input.routes.relay.routeId)) {
      throw new Error('PAIRING_LINK_INVALID');
    }
    url.searchParams.set('relay', normalized);
    url.searchParams.set('route', input.routes.relay.routeId);
    routeCount += 1;
  }
  if (routeCount === 0) throw new Error('PAIRING_LINK_INVALID');
  url.searchParams.set('key', input.keyBase64Url);
  url.searchParams.set('code', input.codeBase64Url);
  if (input.name) url.searchParams.set('name', input.name);
  if (input.fingerprint) url.searchParams.set('fp', input.fingerprint);
  return url.toString();
}
