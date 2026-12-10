/**
 * URL 字面比较前的规范化。
 *
 * 为什么需要：Node 的 `pathToFileURL()` 会把路径中的 `~` 百分号编码成 `%7E`，
 * 而 Chromium 回读的帧 URL（`senderFrame.url` / `mainFrame.url`）保留字面 `~`。
 * Windows 8.3 短名（如 `RUNNER~1`、`KPBL83~1`）天然带 `~`，于是「主进程构造的期望 URL」
 * 与「渲染进程实际上报的 URL」在同一物理页面上字面不等，`kpbl:ready` 守卫会静默拒绝，
 * 控制端口永不投递，表现为安装副本冷启动挂死（CI Windows 打包 smoke 的稳定失败根因）。
 *
 * 保证什么：只解码 RFC 3986 §2.3 的未保留字符（ALPHA / DIGIT / `-` / `.` / `_` / `~`）
 * 的百分号编码——这类编码与字面字符语义完全等价，解码不改变 URL 身份；
 * 其余百分号编码统一转大写后原样保留。
 *
 * 不做什么：不解码保留字符（如 `%2F`、`%3F`），避免把编码的分隔符还原成路径/查询结构
 * 而放宽同源判定；不解析、不重排、不触碰查询参数语义。调用方必须对比较的两侧同时使用，
 * 单侧规范化会引入新的不一致。
 */
const UNRESERVED = /[A-Za-z0-9\-._~]/;

/** 将 URL 中未保留字符的百分号编码还原为字面字符，其余编码统一大写；仅用于同源字面比较。 */
export function normalizeUrl(url: string): string {
  return url.replace(/%[0-9A-Fa-f]{2}/g, (encoded) => {
    const char = String.fromCharCode(Number.parseInt(encoded.slice(1), 16));
    return UNRESERVED.test(char) ? char : encoded.toUpperCase();
  });
}

/**
 * 剥离 `#fragment` 后执行主框架 URL 规范化。
 *
 * 主页面内的页内锚点（例如 GFM 脚注或 SVG 锚点）即使改变了 URL 片段，物理文档身份并未离开
 * 期望的渲染入口；剥离片段后再做严格字面比较，防止合法的同文档状态令 IPC 守卫永久误拒。
 */
export function normalizeMainFrameUrl(url: string): string {
  const hashIndex = url.indexOf('#');
  return normalizeUrl(hashIndex >= 0 ? url.slice(0, hashIndex) : url);
}

/**
 * 判断 IPv4 地址（4 个十进制八位组）是否属于本机回环、未指定、链路本地/云元数据或 RFC1918 内网段。
 */
function isPrivateOrLocalIpv4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * 解析标准点分十进制 IPv4；无效返回 `undefined`。
 * WHATWG `new URL()` 会把十六进制/整数/短写 IPv4 归一化为标准点分十进制。
 */
function parseIpv4Octets(hostname: string): [number, number, number, number] | undefined {
  const parts = hostname.split('.');
  if (parts.length !== 4) return undefined;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return undefined;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return undefined;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/**
 * 判断规范化后的 IPv6 主机名（不含方括号）是否指向回环、未指定、链路本地、唯一本地或映射私网 IPv4。
 */
function isPrivateOrLocalIpv6(rawIpv6: string): boolean {
  const ipv6 = rawIpv6.toLowerCase();
  if (ipv6 === '::' || ipv6 === '::1') return true;

  // 处理 IPv4 映射地址：点分形式 `::ffff:127.0.0.1` 或 WHATWG 归一化后的十六进制形式 `::ffff:7f00:1`
  const mappedPrefix = '::ffff:';
  if (ipv6.startsWith(mappedPrefix)) {
    const tail = ipv6.slice(mappedPrefix.length);
    const dotted = parseIpv4Octets(tail);
    if (dotted) return isPrivateOrLocalIpv4(dotted[0], dotted[1]);
    const hexParts = tail.split(':');
    if (hexParts.length === 2 && hexParts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
      const hi = Number.parseInt(hexParts[0]!, 16);
      const a = (hi >> 8) & 0xff;
      const b = hi & 0xff;
      return isPrivateOrLocalIpv4(a, b);
    }
  }

  // 解析首段 16-bit hextet（若以 `::` 开头则首段为 0）
  const firstSegment = ipv6.startsWith('::') ? '0' : (ipv6.split(':')[0] ?? '');
  if (/^[0-9a-f]{1,4}$/.test(firstSegment)) {
    const first = Number.parseInt(firstSegment, 16);
    // fe80::/10 链路本地地址
    if ((first & 0xffc0) === 0xfe80) return true;
    // fc00::/7 唯一本地地址（涵盖 fc00::/8 与 fd00::/8）
    if ((first & 0xfe00) === 0xfc00) return true;
  }

  return false;
}

/**
 * 校验 Markdown 远程图片 URL 是否允许由渲染进程加载。
 *
 * 前置约束：仅放行 `http:` / `https:` 公网主机，拒绝本机回环（`localhost`、`127.0.0.0/8`、`::1`、`0.0.0.0`）、
 * 链路本地/云元数据（`169.254.0.0/16`、`fe80::/10`）、RFC1918 内网（`10/8`、`172.16/12`、`192.168/16`）
 * 与唯一本地 IPv6（`fc00::/7`），防范通过消息正文图片触发本机或局域网 SSRF 探测。
 * 失败边界：无法解析的 URL 一律返回 `false`。
 */
export function isAllowedRemoteImageUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost) return false;

  if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
    return !isPrivateOrLocalIpv6(rawHost.slice(1, -1));
  }

  const host = rawHost.endsWith('.') ? rawHost.slice(0, -1) : rawHost;
  if (!host || host === 'localhost' || host.endsWith('.localhost')) {
    return false;
  }

  if (host.includes(':')) {
    return !isPrivateOrLocalIpv6(host);
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    return !isPrivateOrLocalIpv4(ipv4[0], ipv4[1]);
  }

  return true;
}
