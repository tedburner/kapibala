import { OAuthTokenRequestError, parseWwwAuthenticateBearer } from './client.js';
import type { McpOAuthCredentialStore } from './store.js';
import type { McpOAuthAuthState, McpOAuthTokenPayload } from './types.js';

function isToolCallJsonRpc(init?: RequestInit): boolean {
  if (typeof init?.body !== 'string') return false;
  try {
    const parsed = JSON.parse(init.body) as { method?: string } | Array<{ method?: string }>;
    if (Array.isArray(parsed)) {
      return parsed.some((item) => item?.method === 'tools/call');
    }
    return parsed?.method === 'tools/call';
  } catch {
    return false;
  }
}

/**
 * 为 Streamable HTTP MCP 传输包装 OAuth 2.1 动态鉴权与防重放守卫。
 *
 * 安全红线：
 * - 若调用方已静态配置 `Authorization` 头，绝不覆盖；
 * - 距过期 ≤ 30s 时经 `withRefreshTransaction` 跨进程锁预刷新；
 * - 遇 `401` 绝不隐式拉起浏览器，仅回调 `onAuthStateChange('needs_auth')`；
 * - 仅允许对非 `tools/call` 的幂等请求在刷新后重试一次，严禁隐式重放 `tools/call`。
 */
export function createOAuthMcpFetch(options: {
  readonly baseFetch: typeof fetch;
  readonly serverKey: string;
  readonly resourceUrl: string;
  readonly store: McpOAuthCredentialStore;
  readonly refreshToken?: (
    current: McpOAuthTokenPayload,
    issuer: string,
  ) => Promise<McpOAuthTokenPayload>;
  readonly onAuthStateChange?: (state: McpOAuthAuthState, detail?: string) => void;
}): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    const hasStaticAuth = headers.has('authorization');

    if (!hasStaticAuth) {
      const cred = options.store.read(options.serverKey, options.resourceUrl);
      if (cred.status === 'ok') {
        let token = cred.tokens;
        const expiringSoon =
          token.expiresAt !== undefined && token.expiresAt - Date.now() <= 30_000;
        if (expiringSoon && options.refreshToken && token.refreshToken) {
          const tx = await options.store.withRefreshTransaction(
            options.serverKey,
            options.resourceUrl,
            cred.issuer,
            (curr) => options.refreshToken!(curr, cred.issuer),
          );
          if (tx.status === 'issuer_changed') {
            options.onAuthStateChange?.('issuer_changed');
            throw new Error(
              'OAUTH_ISSUER_CHANGED: Authorization server issuer changed; re-auth required',
            );
          }
          if (tx.tokens) token = tx.tokens;
        }
        headers.set('Authorization', `${token.tokenType || 'Bearer'} ${token.accessToken}`);
      }
    }

    const firstRes = await options.baseFetch(input, { ...init, headers });
    if (firstRes.status !== 401 || hasStaticAuth) {
      return firstRes;
    }

    const challenge = parseWwwAuthenticateBearer(firstRes.headers.get('www-authenticate'));
    const cred = options.store.read(options.serverKey, options.resourceUrl);
    // 严格禁止对 tools/call 隐式重放；仅允许对非 tools/call 的幂等请求尝试一次刷新重试。
    if (
      !isToolCallJsonRpc(init) &&
      cred.status === 'ok' &&
      cred.tokens.refreshToken &&
      options.refreshToken
    ) {
      try {
        const tx = await options.store.withRefreshTransaction(
          options.serverKey,
          options.resourceUrl,
          cred.issuer,
          (curr) => options.refreshToken!(curr, cred.issuer),
          { refreshMarginMs: Number.MAX_SAFE_INTEGER },
        );
        if (tx.status === 'issuer_changed') {
          options.onAuthStateChange?.('issuer_changed');
          return firstRes;
        }
        if (tx.tokens) {
          const retryHeaders = new Headers(init?.headers);
          retryHeaders.set(
            'Authorization',
            `${tx.tokens.tokenType || 'Bearer'} ${tx.tokens.accessToken}`,
          );
          return options.baseFetch(input, { ...init, headers: retryHeaders });
        }
      } catch (err) {
        // 仅 invalid_grant / invalid_client 才清除失效令牌；网络故障与 5xx 必须保留刷新令牌。
        if (err instanceof OAuthTokenRequestError && err.credentialInvalid) {
          options.store.delete(options.serverKey, options.resourceUrl);
        }
        // 其余异常统一落到下方 needs_auth 上报，不隐式重放 tools/call。
      }
    }

    options.onAuthStateChange?.('needs_auth', challenge.resourceMetadata);
    return firstRes;
  };
}
