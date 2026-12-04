import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import { KapibalaError } from '../../errors/index.js';
import { pinnedNodeFetch } from '../tools/builtin/web-fetch.js';
import { type DnsLookupFunction, checkIpRestricted } from './ip-security.js';

/** 受控 HTTPS GET 的结果；正文已完成大小上限裁剪，调用方仍须自行校验内容类型。 */
export interface PinnedHttpGetResult {
  readonly url: string;
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

/** `pinnedHttpGet` 参数；信号取消后立即终止在途请求。 */
export interface PinnedHttpGetOptions {
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly maxRedirects?: number;
  readonly maxBytes?: number;
  readonly lookup?: DnsLookupFunction;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function failure(code: string, message: string): KapibalaError {
  return new KapibalaError(message, { code, safeMessage: message });
}

function defaultLookup(
  hostname: string,
): Promise<ReadonlyArray<{ address: string; family: number }>> {
  return dns.lookup(hostname, { all: true, verbatim: true });
}

/**
 * 连接级 IP 固定的 HTTPS GET；所有重定向逐跳重新解析并校验全部 A/AAAA 记录。
 *
 * 安全边界：
 * - 拒绝私网、回环、链路本地与云元数据网段；同一主机只要有一条受限记录即整体拒绝；
 * - HTTPS 不允许降级到 HTTP；最多跟随 5 跳；
 * - 正文超过 `maxBytes` 立即中止，不把无界内容读入内存；
 * - 使用 `pinnedNodeFetch` 的 `lookup` 覆盖，根除 DNS Rebinding 与建连地址漂移。
 */
export async function pinnedHttpGet(
  input: string | URL,
  options: PinnedHttpGetOptions = {},
): Promise<PinnedHttpGetResult> {
  const maxRedirects = Math.min(options.maxRedirects ?? 5, 5);
  const maxBytes = Math.max(1, Math.min(options.maxBytes ?? 50 * 1024 * 1024, 512 * 1024 * 1024));
  const lookup = options.lookup ?? defaultLookup;
  let current = new URL(input.toString());
  let previousProtocol = current.protocol;
  for (let redirect = 0; ; redirect++) {
    options.signal?.throwIfAborted();
    if (current.protocol !== 'http:' && current.protocol !== 'https:')
      throw failure('PINNED_HTTP_PROTOCOL', '只允许 http/https 下载');
    if (previousProtocol === 'https:' && current.protocol === 'http:')
      throw failure('PINNED_HTTP_TLS_DOWNGRADE', '拒绝 HTTPS 重定向降级到 HTTP');
    previousProtocol = current.protocol;
    const hostname = current.hostname.replace(/^\[|\]$/g, '');
    let addresses: ReadonlyArray<{ address: string; family: number }>;
    if (isIP(hostname)) {
      addresses = [{ address: hostname, family: isIP(hostname) }];
    } else {
      addresses = await lookup(hostname);
    }
    if (!addresses.length) throw failure('PINNED_HTTP_DNS', 'DNS 未返回可用地址');
    for (const entry of addresses) {
      const check = checkIpRestricted(entry.address);
      if (check.restricted)
        throw failure(
          'PINNED_HTTP_BLOCKED',
          `目标主机解析到受限地址（${check.reason ?? '私网或保留网段'}）`,
        );
    }
    const response = await pinnedNodeFetch(
      current,
      addresses[0]!.address,
      options.headers ?? {},
      options.signal ?? new AbortController().signal,
    );
    if (REDIRECT_STATUSES.has(response.status)) {
      if (redirect >= maxRedirects)
        throw failure('PINNED_HTTP_REDIRECT_LIMIT', '重定向超过 5 跳上限');
      const location = response.headers.get('location');
      if (!location) throw failure('PINNED_HTTP_REDIRECT', '重定向缺少 Location');
      current = new URL(location, current);
      await response.body?.cancel().catch(() => undefined);
      continue;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        options.signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw failure('PINNED_HTTP_TOO_LARGE', `下载正文超过 ${maxBytes} 字节上限`);
        }
        chunks.push(Buffer.from(value));
      }
    }
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return {
      url: current.toString(),
      status: response.status,
      headers,
      body: Buffer.concat(chunks),
    };
  }
}
