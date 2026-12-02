import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { AbortError, ToolError } from '../../../errors/index.js';
import { digestLogPath } from '../../../extensibility/logging/index.js';
import { htmlToMarkdown, htmlToPlainText } from '../../net/html-markdown.js';
import {
  type DnsLookupFunction,
  resolveAndValidateHostIps,
  validatePublicHttpUrl,
} from '../../net/ip-security.js';
import type { PermissionRule } from '../../security/permissions.js';
import {
  type ScopedPermissionRuleEntry,
  evaluatePermissionRuleEntries,
} from '../../security/rules.js';
import { type ToolContext, defineTool } from '../index.js';

/** `web_fetch` 响应体流式读取硬上限：5 MiB。 */
export const MAX_WEB_FETCH_BYTES = 5 * 1024 * 1024;

/** `web_fetch` 单次调用最大手动跟随重定向跳数。 */
export const MAX_WEB_FETCH_REDIRECTS = 10;

/** `web_fetch` 默认超时秒数（允许范围 `1..60` 秒）。 */
export const DEFAULT_WEB_FETCH_TIMEOUT_SECONDS = 30;

/** `web_fetch` 支持的输出格式。 */
export type WebFetchFormat = 'markdown' | 'text' | 'html';

/** `web_fetch` 入参契约。 */
export type WebFetchInput = {
  readonly url: string;
  readonly format?: WebFetchFormat;
  readonly timeout_seconds?: number;
};

/** `createWebFetchTool` 可选依赖注入（供确定性单元测试替换 DNS 解析与底层 HTTP 客户端）。 */
export interface CreateWebFetchToolOptions {
  readonly lookup?: DnsLookupFunction;
  readonly fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  /** 可选按重定向后的完整 URL 检查站点级 `deny` 规则钩子。 */
  readonly isUrlDenied?: (url: URL, ctx: ToolContext) => boolean;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const SECRET_OUTPUT_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk|rk|pk|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs])-[A-Za-z0-9_-]{10,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b((?:api[_-]?key|access[_-]?token|client[_-]?secret|password|secret)["']?\s*[:=]\s*["']?)[^\s"'&<>]{8,}/gi,
];

/**
 * 对抓取转换后的网页文本执行常见凭证与密钥模式脱敏，避免公网示例或误暴露页面中的真实 Token 进入模型上下文。
 */
export function redactFetchedContent(text: string): string {
  let result = text;
  for (const pattern of SECRET_OUTPUT_PATTERNS) {
    result = result.replace(pattern, (match, prefix?: string) =>
      typeof prefix === 'string' && match.startsWith(prefix) ? `${prefix}[REDACTED]` : '[REDACTED]',
    );
  }
  return result;
}

function isAllowedTextMimeType(contentTypeHeader: string | null): {
  allowed: boolean;
  mime: string;
} {
  if (!contentTypeHeader || !contentTypeHeader.trim()) {
    return { allowed: true, mime: 'text/plain' };
  }
  const mime = contentTypeHeader.split(';')[0]!.trim().toLowerCase();
  if (!mime) return { allowed: true, mime: 'text/plain' };
  if (mime.startsWith('text/')) return { allowed: true, mime };
  if (
    mime === 'application/json' ||
    mime.endsWith('+json') ||
    mime === 'application/xml' ||
    mime.endsWith('+xml') ||
    mime === 'application/xhtml+xml' ||
    mime === 'application/javascript' ||
    mime === 'application/x-javascript' ||
    mime === 'application/ecmascript'
  ) {
    return { allowed: true, mime };
  }
  return { allowed: false, mime };
}

function isDeniedByPermissionRules(
  url: URL,
  rules: readonly PermissionRule[] | undefined,
  scopedRules?: readonly ScopedPermissionRuleEntry[],
): boolean {
  if (scopedRules && scopedRules.length > 0) {
    const hit = evaluatePermissionRuleEntries(scopedRules, {
      toolName: 'web_fetch',
      riskClass: 'network',
      url: url.toString(),
    });
    if (hit?.decision === 'deny') return true;
  }
  if (!rules || rules.length === 0) return false;
  const href = url.toString();
  for (const rule of rules) {
    if (rule.action !== 'deny') continue;
    if (rule.tool === 'web_fetch' || rule.capability === 'net:outbound') {
      return true;
    }
    const maybeResource = (rule as PermissionRule & { resource?: unknown }).resource;
    if (typeof maybeResource === 'string' && maybeResource.trim()) {
      const pattern = maybeResource.trim();
      if (pattern.endsWith('*')) {
        const prefix = pattern.slice(0, -1);
        if (href.startsWith(prefix)) return true;
      } else if (href === pattern) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 零依赖绑定预校验安全 IP 的 Node `http`/`https` 请求执行器，根除 `dns.lookup` 与实际建连之间的 DNS Rebinding 竞态。
 */
export async function pinnedNodeFetch(
  targetUrl: URL,
  pinnedIp: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  if (signal.aborted) throw new AbortError();
  const isHttps = targetUrl.protocol === 'https:';
  const requestModule = isHttps ? https : http;
  const family = isIP(pinnedIp) === 6 ? 6 : 4;

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      req.destroy(new AbortError());
      reject(new AbortError());
    };

    const req = requestModule.request(
      targetUrl,
      {
        method: 'GET',
        headers: {
          Host: targetUrl.host,
          ...headers,
        },
        ...(isHttps && isIP(targetUrl.hostname.replace(/^\[|\]$/g, '')) === 0
          ? { servername: targetUrl.hostname }
          : {}),
        lookup: (_hostname, lookupOpts, callback) => {
          const optsObj = typeof lookupOpts === 'object' && lookupOpts !== null ? lookupOpts : {};
          if ((optsObj as { all?: boolean }).all) {
            (
              callback as (
                err: Error | null,
                addresses: Array<{ address: string; family: number }>,
              ) => void
            )(null, [{ address: pinnedIp, family }]);
          } else {
            (callback as (err: Error | null, address: string, family: number) => void)(
              null,
              pinnedIp,
              family,
            );
          }
        },
      },
      (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);

        const responseHeaders = new Headers();
        try {
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') responseHeaders.set(k, v);
            else if (Array.isArray(v)) responseHeaders.set(k, v.join(', '));
          }
        } catch (error) {
          res.destroy();
          reject(
            new ToolError(
              `Failed to parse HTTP response headers: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
          return;
        }

        const status = res.statusCode ?? 500;
        const isNullBodyStatus =
          REDIRECT_STATUSES.has(status) || status === 204 || status === 205 || status === 304;
        if (isNullBodyStatus) {
          res.resume();
          try {
            resolve(new Response(null, { status, headers: responseHeaders }));
          } catch (error) {
            reject(
              new ToolError(
                `Failed to construct HTTP response (status ${status}): ${error instanceof Error ? error.message : String(error)}`,
              ),
            );
          }
          return;
        }

        let streamSettled = false;
        let onStreamAbort: (() => void) | undefined;
        const cleanupStream = () => {
          if (onStreamAbort) {
            signal.removeEventListener('abort', onStreamAbort);
            onStreamAbort = undefined;
          }
        };
        const toAbortError = (reason?: unknown): Error =>
          reason instanceof Error ? reason : new AbortError();

        const bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            const failStream = (err: Error) => {
              if (streamSettled) return;
              streamSettled = true;
              cleanupStream();
              try {
                controller.error(err);
              } catch {
                // controller 已关闭或已处于错误态时忽略二次通知
              }
            };
            onStreamAbort = () => {
              res.destroy();
              failStream(toAbortError(signal.reason));
            };
            if (signal.aborted) {
              onStreamAbort();
              return;
            }
            signal.addEventListener('abort', onStreamAbort, { once: true });
            res.on('data', (chunk: Buffer) => {
              if (streamSettled) return;
              controller.enqueue(new Uint8Array(chunk));
            });
            res.on('end', () => {
              if (streamSettled) return;
              streamSettled = true;
              cleanupStream();
              controller.close();
            });
            res.on('error', (err) => {
              failStream(err instanceof Error ? err : new Error(String(err)));
            });
            res.on('close', () => {
              if (!streamSettled && !res.complete) {
                failStream(new ToolError('Response stream closed prematurely'));
              }
            });
          },
          cancel() {
            streamSettled = true;
            cleanupStream();
            res.destroy();
          },
        });

        try {
          resolve(new Response(bodyStream, { status, headers: responseHeaders }));
        } catch (error) {
          res.destroy();
          reject(
            new ToolError(
              `Failed to construct HTTP response (status ${status}): ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        }
      },
    );

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    signal.addEventListener('abort', onAbort, { once: true });
    req.end();
  });
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new ToolError(
        `Response Content-Length (${declaredBytes} bytes) exceeds 5 MiB limit (${maxBytes} bytes)`,
      );
    }
  }

  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let finished = false;
  let rejectOnAbort: ((err: Error) => void) | undefined;
  const onAbort = () => {
    rejectOnAbort?.(new AbortError());
  };
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = reject;
    if (signal.aborted) {
      reject(new AbortError());
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
  // 防止正常读完后触发的 abort 产生未处理拒绝
  abortPromise.catch(() => {});

  try {
    while (true) {
      if (signal.aborted) {
        throw new AbortError();
      }
      const readPromise = reader.read();
      // abort 抢先胜出时吞掉挂起 read 的迟到拒绝，避免 unhandledRejection
      readPromise.catch(() => {});
      const { done, value } = await Promise.race([readPromise, abortPromise]);
      if (done) {
        finished = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        throw new ToolError(`Response body exceeds 5 MiB limit (${maxBytes} bytes)`);
      }
      // 首块 NUL 字节嗅探拦截伪装为 text/plain 的二进制载荷
      if (chunks.length === 0) {
        const probeLen = Math.min(value.byteLength, 4096);
        for (let idx = 0; idx < probeLen; idx++) {
          if (value[idx] === 0) {
            throw new ToolError('Cannot read binary response payload containing NUL bytes');
          }
        }
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }

  return Buffer.concat(chunks).toString('utf-8');
}

/**
 * 创建内置受控只读网页抓取工具 `web_fetch`（019 §4.2）。
 *
 * 强制安全契约：
 * - 严格公网模式（`allowLoopback = false`）：拦截全部私网、CGNAT、云元数据、保留地址与本地回环，命中时必写 `core.net` `audit` 事件（`net.ssrf_blocked`，仅记 `hostDigest` 与 `redirectCount`，绝不记录查询串 Token 或内嵌凭据）；
 * - `redirect: 'manual'` 最多跟随 10 跳，每一跳重新执行协议/凭据检查、权限 `deny` 规则复核及 DNS SSRF 预解析校验；
 * - 流式字节硬上限 `5 MiB`，仅接受文本类 `Content-Type`，HTML 经零依赖状态机转 Markdown 并做敏感凭证脱敏。
 */
export function createWebFetchTool(options: CreateWebFetchToolOptions = {}) {
  return defineTool({
    name: 'web_fetch',
    description:
      'Fetch a public HTTP/HTTPS web page or documentation URL in read-only mode and convert HTML into clean Markdown or plain text.',
    metadata: {
      source: 'builtin',
      permissions: ['net:outbound'],
      readOnlyHint: true,
      managesTimeout: true,
    },
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Public http:// or https:// URL to fetch.',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'text', 'html'],
          description: 'Output format for HTML pages (default "markdown").',
        },
        timeout_seconds: {
          type: 'number',
          minimum: 1,
          maximum: 60,
          description: 'Request timeout in seconds (1 to 60, default 30).',
        },
      },
      required: ['url'],
    },
    validateInput(input: WebFetchInput) {
      if (!input || typeof input.url !== 'string' || !input.url.trim()) {
        return { valid: false, message: 'url must be a non-empty string' };
      }
      if (
        input.format !== undefined &&
        input.format !== 'markdown' &&
        input.format !== 'text' &&
        input.format !== 'html'
      ) {
        return { valid: false, message: 'format must be one of "markdown", "text", or "html"' };
      }
      return { valid: true };
    },
    async execute(input: WebFetchInput, ctx): Promise<string> {
      if (ctx.signal?.aborted) throw new AbortError();
      const format: WebFetchFormat = input.format ?? 'markdown';
      const rawTimeout =
        typeof input.timeout_seconds === 'number' && Number.isFinite(input.timeout_seconds)
          ? input.timeout_seconds
          : DEFAULT_WEB_FETCH_TIMEOUT_SECONDS;
      const timeoutMs = Math.min(60, Math.max(1, Math.round(rawTimeout))) * 1000;

      const controller = new AbortController();
      const onParentAbort = () => controller.abort();
      if (ctx.signal?.aborted) controller.abort();
      else ctx.signal?.addEventListener('abort', onParentAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      const recordSsrfAudit = async (hostname: string, redirectCount: number): Promise<void> => {
        if (!ctx.eventLogger) return;
        await ctx.eventLogger.recordAudit({
          level: 'warn',
          domain: 'core.net',
          event: 'net.ssrf_blocked',
          sessionId: ctx.sessionId ?? 'anonymous',
          ...(ctx.runId ? { runId: ctx.runId } : {}),
          ...(ctx.toolCallId ? { toolUseId: ctx.toolCallId } : {}),
          fields: {
            toolName: 'web_fetch',
            hostDigest: digestLogPath(hostname || 'invalid-host'),
            redirectCount,
            status: 'blocked',
          },
        });
      };

      try {
        let currentRawUrl = input.url.trim();
        let redirectCount = 0;

        while (true) {
          if (controller.signal.aborted) {
            if (ctx.signal?.aborted) throw new AbortError();
            throw new ToolError(`web_fetch timed out after ${timeoutMs / 1000}s`, 'TOOL_TIMEOUT');
          }

          const urlCheck = validatePublicHttpUrl(currentRawUrl);
          if (!urlCheck.valid) {
            if (urlCheck.ssrfBlocked) {
              await recordSsrfAudit(urlCheck.hostname ?? 'blocked-host', redirectCount);
            }
            throw new ToolError(urlCheck.error, 'PERMISSION_DENIED');
          }

          const currentUrl = urlCheck.url;
          if (
            isDeniedByPermissionRules(currentUrl, ctx.permissionRules, ctx.scopedPermissionRules) ||
            options.isUrlDenied?.(currentUrl, ctx)
          ) {
            throw new ToolError(
              `Access to '${currentUrl.origin}' is denied by permission rules`,
              'PERMISSION_DENIED',
            );
          }

          let safeIps: string[];
          try {
            safeIps = await new Promise<string[]>((resolve, reject) => {
              if (controller.signal.aborted) {
                reject(controller.signal.reason ?? new Error('Request aborted'));
                return;
              }
              const onAbort = () => {
                reject(controller.signal.reason ?? new Error('Request aborted'));
              };
              controller.signal.addEventListener('abort', onAbort, { once: true });
              resolveAndValidateHostIps(currentUrl.hostname, false, options.lookup).then(
                (ips) => {
                  controller.signal.removeEventListener('abort', onAbort);
                  resolve(ips);
                },
                (lookupErr) => {
                  controller.signal.removeEventListener('abort', onAbort);
                  reject(lookupErr);
                },
              );
            });
          } catch (err: unknown) {
            if (ctx.signal?.aborted) {
              throw new AbortError();
            }
            if (controller.signal.aborted) {
              throw new ToolError(`web_fetch timed out after ${timeoutMs / 1000}s`, 'TOOL_TIMEOUT');
            }
            const msg = err instanceof Error ? err.message : 'Host validation failed';
            if (/blocked|restricted|loopback|SSRF/i.test(msg)) {
              await recordSsrfAudit(currentUrl.hostname, redirectCount);
              throw new ToolError(
                `SSRF protection blocked target host: ${msg}`,
                'PERMISSION_DENIED',
              );
            }
            throw new ToolError(msg);
          }

          const acceptHeader =
            format === 'markdown'
              ? 'text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8, text/plain;q=0.7, application/json;q=0.6'
              : format === 'text'
                ? 'text/plain, text/html;q=0.9, text/markdown;q=0.8, application/json;q=0.6'
                : 'text/html, application/xhtml+xml, text/plain;q=0.8, application/json;q=0.6';

          const reqHeaders: Record<string, string> = {
            Accept: acceptHeader,
            'User-Agent': 'Kapibala-WebFetch/0.1 (+https://github.com/tedburner/kapibala)',
          };

          let response: Response;
          try {
            response = options.fetchImpl
              ? await options.fetchImpl(currentUrl.toString(), {
                  method: 'GET',
                  redirect: 'manual',
                  headers: reqHeaders,
                  signal: controller.signal,
                })
              : await pinnedNodeFetch(currentUrl, safeIps[0]!, reqHeaders, controller.signal);
          } catch (err: unknown) {
            if (ctx.signal?.aborted) throw new AbortError();
            if (controller.signal.aborted) {
              throw new ToolError(`web_fetch timed out after ${timeoutMs / 1000}s`, 'TOOL_TIMEOUT');
            }
            throw new ToolError(
              `Network request failed for '${currentUrl.origin}${currentUrl.pathname}': ${err instanceof Error ? err.message : String(err)}`,
            );
          }

          if (REDIRECT_STATUSES.has(response.status)) {
            await response.body?.cancel().catch(() => {});
            const location = response.headers.get('location');
            if (!location) {
              throw new ToolError(`Redirect response (${response.status}) missing Location header`);
            }
            redirectCount += 1;
            if (redirectCount > MAX_WEB_FETCH_REDIRECTS) {
              throw new ToolError(`Exceeded maximum redirect hops (${MAX_WEB_FETCH_REDIRECTS})`);
            }
            let resolvedNext: URL;
            try {
              resolvedNext = new URL(location, currentUrl);
            } catch {
              throw new ToolError('Redirect Location header is not a valid URL');
            }
            const nextUrlCheck = validatePublicHttpUrl(resolvedNext.toString());
            if (!nextUrlCheck.valid) {
              if (nextUrlCheck.ssrfBlocked) {
                await recordSsrfAudit(nextUrlCheck.hostname ?? 'blocked-host', redirectCount);
              }
              throw new ToolError(nextUrlCheck.error, 'PERMISSION_DENIED');
            }
            const nextUrl = nextUrlCheck.url;
            if (currentUrl.protocol === 'https:' && nextUrl.protocol === 'http:') {
              throw new ToolError(
                `Blocked insecure protocol downgrade redirect from HTTPS to HTTP (${nextUrl.origin})`,
                'PERMISSION_DENIED',
              );
            }
            if (nextUrl.origin.toLowerCase() !== currentUrl.origin.toLowerCase()) {
              return redactFetchedContent(
                `Redirected (${response.status}) to a different origin: ${nextUrl.toString()}\nCross-origin redirects are not followed automatically so origin permissions can be re-evaluated. Issue a new web_fetch call for "${nextUrl.toString()}" if you want to fetch content from that origin.`,
              );
            }
            currentRawUrl = nextUrl.toString();
            continue;
          }

          if (response.status < 200 || response.status >= 300) {
            await response.body?.cancel().catch(() => {});
            throw new ToolError(
              `HTTP ${response.status} returned when fetching ${currentUrl.origin}${currentUrl.pathname}`,
            );
          }

          const mimeCheck = isAllowedTextMimeType(response.headers.get('content-type'));
          if (!mimeCheck.allowed) {
            await response.body?.cancel().catch(() => {});
            throw new ToolError(`Unsupported binary or non-text Content-Type '${mimeCheck.mime}'`);
          }

          let rawBody: string;
          try {
            rawBody = await readBoundedResponseText(
              response,
              MAX_WEB_FETCH_BYTES,
              controller.signal,
            );
          } catch (err: unknown) {
            if (ctx.signal?.aborted) throw new AbortError();
            if (controller.signal.aborted) {
              throw new ToolError(`web_fetch timed out after ${timeoutMs / 1000}s`, 'TOOL_TIMEOUT');
            }
            throw err;
          }

          const isHtml =
            mimeCheck.mime === 'text/html' || mimeCheck.mime === 'application/xhtml+xml';
          let formatted: string;
          if (isHtml && format === 'markdown') {
            formatted = htmlToMarkdown(rawBody);
          } else if (isHtml && format === 'text') {
            formatted = htmlToPlainText(rawBody);
          } else {
            formatted = rawBody;
          }

          return redactFetchedContent(formatted);
        }
      } finally {
        clearTimeout(timer);
        ctx.signal?.removeEventListener('abort', onParentAbort);
      }
    },
  });
}

/** 默认内置 `web_fetch` 工具单例。 */
export const webFetchTool = createWebFetchTool();
