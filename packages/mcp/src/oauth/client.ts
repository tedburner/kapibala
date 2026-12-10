import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type {
  AuthorizationServerMetadata,
  McpOAuthStaticConfig,
  McpOAuthTokenPayload,
  OAuthDiscoveryResult,
  ProtectedResourceMetadata,
} from './types.js';

/** 判断主机名是否为本机回环或私网段（用于阻断公网 MCP 借发现链发起本机 SSRF）。 */
export function isLoopbackOrPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return true;
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b! >= 16 && b! <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  if (net.isIPv6(host)) {
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return true;
  }
  return false;
}

/** 校验发现链 URL：公网 MCP 端点返回的发现/授权 URL 严禁指向本机 loopback 或私网地址。 */
export function assertSafeDiscoveryUrl(targetUrl: string, mcpEndpointUrl: string): URL {
  const parsed = new URL(targetUrl);
  const mcpUrl = new URL(mcpEndpointUrl);
  const mcpIsLocal = isLoopbackOrPrivateHost(mcpUrl.hostname);
  if (!mcpIsLocal && isLoopbackOrPrivateHost(parsed.hostname)) {
    throw new Error(
      `OAUTH_SSRF_BLOCKED: 公网 MCP 端点禁止将发现或授权地址指向本机/私网 (${parsed.hostname})`,
    );
  }
  if (!mcpIsLocal && parsed.protocol !== 'https:') {
    throw new Error(`OAUTH_HTTPS_REQUIRED: 公网 OAuth 端点必须使用 HTTPS (${parsed.toString()})`);
  }
  return parsed;
}

/** 解析 HTTP 401 `WWW-Authenticate: Bearer ...` 中的 `resource_metadata` 与 `scope`。 */
export function parseWwwAuthenticateBearer(header: string | null): {
  readonly resourceMetadata?: string;
  readonly scope?: string;
} {
  if (!header) return {};
  const metaMatch = /resource_metadata="([^"]+)"/i.exec(header);
  const scopeMatch = /scope="([^"]+)"/i.exec(header);
  return {
    ...(metaMatch ? { resourceMetadata: metaMatch[1] } : {}),
    ...(scopeMatch ? { scope: scopeMatch[1] } : {}),
  };
}

/** 生成 PKCE `S256` verifier / challenge 与一次性 `state`。 */
export function generatePkceAndState(): {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly state: string;
} {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const state = randomBytes(24).toString('base64url');
  return { codeVerifier, codeChallenge, state };
}

/**
 * OAuth 令牌端点错误；仅 `invalid_grant` / `invalid_client` 表示本地凭据已不可恢复。
 *
 * 设计取舍：网络故障与 5xx 必须保留刷新令牌（服务端临时不可用不应逼迫重新授权），
 * 因此把错误码与 HTTP 状态显式建模，而不是依赖错误文案。
 */
export class OAuthTokenRequestError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly detail?: string,
  ) {
    super(
      `OAUTH_TOKEN_REQUEST_FAILED: HTTP ${status}${code ? ` (${code})` : ''}${detail ? ` - ${detail}` : ''}`,
    );
    this.name = 'OAuthTokenRequestError';
  }

  /** 仅当授权服务器明确判定凭据失效时才为 true。 */
  get credentialInvalid(): boolean {
    return this.code === 'invalid_grant' || this.code === 'invalid_client';
  }
}

const KNOWN_OAUTH_TOKEN_ERROR_CODES = new Set([
  'invalid_grant',
  'invalid_client',
  'invalid_request',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
  'access_denied',
  'server_error',
  'temporarily_unavailable',
]);

const KNOWN_OAUTH_LOGIN_ERROR_PREFIXES = [
  'OAUTH_CALLBACK_TIMEOUT',
  'OAUTH_CALLBACK_ERROR',
  'OAUTH_STATE_MISMATCH',
  'OAUTH_CODE_MISSING',
  'OAUTH_TOKEN_EXCHANGE_FAILED',
  'OAUTH_CREDENTIAL_OWNED_BY_DESKTOP',
  'OAUTH_SSRF_BLOCKED',
  'OAUTH_HTTPS_REQUIRED',
] as const;

/**
 * 将 OAuth 登录回调或换票阶段的异常映射为受控白名单错误码，
 * 避免将原始异常消息或响应正文片段写入审计/运行日志。
 */
export function classifyOAuthLoginErrorCode(err: unknown): string {
  if (err instanceof OAuthTokenRequestError) {
    if (KNOWN_OAUTH_TOKEN_ERROR_CODES.has(err.code)) {
      return `OAUTH_TOKEN_${err.code.toUpperCase()}`;
    }
    return `OAUTH_TOKEN_HTTP_${err.status}`;
  }
  if (err instanceof Error) {
    for (const prefix of KNOWN_OAUTH_LOGIN_ERROR_PREFIXES) {
      if (err.message === prefix || err.message.startsWith(`${prefix}:`)) {
        return prefix;
      }
    }
  }
  return 'OAUTH_LOGIN_FAILED';
}

async function parseTokenError(res: Response): Promise<OAuthTokenRequestError> {
  let code = '';
  let detail: string | undefined;
  try {
    const data = (await res.json()) as { error?: string; error_description?: string };
    code = data.error ?? '';
    detail = data.error_description;
  } catch {
    /* 非 JSON 错误体按无错误码处理，交由调用方按 5xx/网络故障保守处理。 */
  }
  return new OAuthTokenRequestError(code, res.status, detail);
}

/** RFC 7591 动态客户端注册结果（公共客户端通常无 clientSecret）。 */
export interface OAuthClientRegistration {
  readonly clientId: string;
  readonly clientSecret?: string;
}

/**
 * 按 RFC 7591 向授权服务器执行动态客户端注册（DCR）。
 *
 * 前置约束：`registrationEndpoint` 必须已通过发现阶段的 HTTPS/SSRF 校验；
 * 仅在配置未提供静态 `clientId` 且 AS 暴露 `registration_endpoint` 时调用。
 * 失败边界：HTTP 非 2xx 或响应缺少 `client_id` 时抛 `OAUTH_REGISTRATION_FAILED`。
 */
export async function registerOAuthClient(input: {
  readonly registrationEndpoint: string;
  readonly redirectUri: string;
  readonly clientName?: string;
  readonly scopes?: readonly string[];
  readonly fetchImpl?: typeof fetch;
}): Promise<OAuthClientRegistration> {
  const fetchFn = input.fetchImpl ?? fetch;
  const res = await fetchFn(input.registrationEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: input.clientName ?? 'Kapibala',
      redirect_uris: [input.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      // 本实现强制 PKCE，默认按公共客户端注册；AS 若仍下发 secret 则在令牌请求中携带。
      token_endpoint_auth_method: 'none',
      ...(input.scopes && input.scopes.length > 0 ? { scope: input.scopes.join(' ') } : {}),
    }),
  });
  if (!res.ok) {
    throw new Error(`OAUTH_REGISTRATION_FAILED: HTTP ${res.status}`);
  }
  const data = (await res.json()) as { client_id?: string; client_secret?: string };
  if (!data.client_id) {
    throw new Error('OAUTH_REGISTRATION_FAILED: missing client_id');
  }
  return {
    clientId: data.client_id,
    ...(data.client_secret ? { clientSecret: data.client_secret } : {}),
  };
}

/**
 * 执行 RFC 9728 → RFC 8414/OIDC OAuth 2.1 完整发现与绑定校验。
 *
 * 强制校验：
 * - 公网 MCP 端点指向 loopback/私网一律拦截；
 * - RFC 9728 `resource` 必须归属当前 MCP 端点；
 * - RFC 8414 §3.3 AS Metadata 中的 `issuer` 必须与预期 issuer 精确一致。
 */
export async function discoverMcpOAuth(input: {
  readonly mcpEndpointUrl: string;
  readonly wwwAuthenticate?: string | null;
  readonly staticConfig?: McpOAuthStaticConfig;
  readonly fetchImpl?: typeof fetch;
}): Promise<OAuthDiscoveryResult> {
  const fetchFn = input.fetchImpl ?? fetch;
  const normalizedResource = new URL(input.mcpEndpointUrl).toString().replace(/\/+$/, '');
  const challenge = parseWwwAuthenticateBearer(input.wwwAuthenticate ?? null);
  let asIssuer: string | undefined;
  let asMetadataUrl: string | undefined = input.staticConfig?.authServerMetadataUrl;
  let scopes: string[] = input.staticConfig?.scopes
    ? [...input.staticConfig.scopes]
    : challenge.scope
      ? challenge.scope.split(/\s+/).filter(Boolean)
      : [];

  if (!asMetadataUrl) {
    const prmUrl =
      challenge.resourceMetadata ??
      new URL('/.well-known/oauth-protected-resource', normalizedResource).toString();
    assertSafeDiscoveryUrl(prmUrl, normalizedResource);
    const prmRes = await fetchFn(prmUrl, { headers: { Accept: 'application/json' } });
    if (!prmRes.ok) {
      throw new Error(`OAUTH_DISCOVERY_FAILED: Protected Resource Metadata HTTP ${prmRes.status}`);
    }
    const prm = (await prmRes.json()) as ProtectedResourceMetadata;
    const declaredResource = new URL(prm.resource).toString().replace(/\/+$/, '');
    if (
      declaredResource !== normalizedResource &&
      !normalizedResource.startsWith(`${declaredResource}/`)
    ) {
      throw new Error(
        `OAUTH_RESOURCE_MISMATCH: PRM resource (${declaredResource}) does not match MCP endpoint (${normalizedResource})`,
      );
    }
    asIssuer = prm.authorization_servers?.[0]?.replace(/\/+$/, '');
    if (!asIssuer) {
      throw new Error(
        'OAUTH_DISCOVERY_FAILED: No authorization_servers in Protected Resource Metadata',
      );
    }
    assertSafeDiscoveryUrl(asIssuer, normalizedResource);
    if (scopes.length === 0 && prm.scopes_supported?.length) {
      scopes = [...prm.scopes_supported];
    }
    asMetadataUrl = `${asIssuer}/.well-known/oauth-authorization-server`;
  } else {
    const parsedMeta = assertSafeDiscoveryUrl(asMetadataUrl, normalizedResource);
    asIssuer = parsedMeta.origin;
  }

  assertSafeDiscoveryUrl(asMetadataUrl, normalizedResource);
  const asRes = await fetchFn(asMetadataUrl, { headers: { Accept: 'application/json' } });
  if (!asRes.ok) {
    throw new Error(`OAUTH_DISCOVERY_FAILED: AS Metadata HTTP ${asRes.status}`);
  }
  const asMeta = (await asRes.json()) as AuthorizationServerMetadata;
  const declaredIssuer = asMeta.issuer?.replace(/\/+$/, '');
  if (!declaredIssuer || (asIssuer && declaredIssuer !== asIssuer)) {
    throw new Error(
      `OAUTH_ISSUER_MISMATCH: RFC 8414 §3.3 issuer mismatch (expected ${asIssuer}, got ${declaredIssuer})`,
    );
  }
  assertSafeDiscoveryUrl(asMeta.authorization_endpoint, normalizedResource);
  assertSafeDiscoveryUrl(asMeta.token_endpoint, normalizedResource);
  if (asMeta.registration_endpoint) {
    assertSafeDiscoveryUrl(asMeta.registration_endpoint, normalizedResource);
  }
  return {
    resource: normalizedResource,
    issuer: declaredIssuer,
    authorizationEndpoint: asMeta.authorization_endpoint,
    tokenEndpoint: asMeta.token_endpoint,
    ...(asMeta.registration_endpoint ? { registrationEndpoint: asMeta.registration_endpoint } : {}),
    scopes,
  };
}

/** 构造带 PKCE `S256`、`state` 与 RFC 8707 `resource` 绑定的 OAuth 2.1 授权 URL。 */
export function buildOAuthAuthorizeUrl(input: {
  readonly discovery: OAuthDiscoveryResult;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state: string;
}): string {
  const url = new URL(input.discovery.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', input.state);
  url.searchParams.set('resource', input.discovery.resource);
  if (input.discovery.scopes.length > 0) {
    url.searchParams.set('scope', input.discovery.scopes.join(' '));
  }
  return url.toString();
}

/** 校验回调 URL 或查询参数中的一次性 `state` 与 `code`，拒绝错误回调与重放。 */
export function validateOAuthCallbackParams(
  callbackUrlOrQuery: string,
  expectedState: string,
): { readonly code: string } {
  const parsed = callbackUrlOrQuery.startsWith('http')
    ? new URL(callbackUrlOrQuery)
    : new URL(`http://127.0.0.1/callback?${callbackUrlOrQuery.replace(/^\?/, '')}`);
  const err = parsed.searchParams.get('error');
  if (err) {
    const desc = parsed.searchParams.get('error_description');
    throw new Error(`OAUTH_CALLBACK_ERROR: ${err}${desc ? ` (${desc})` : ''}`);
  }
  const state = parsed.searchParams.get('state');
  if (!state || state !== expectedState) {
    throw new Error('OAUTH_STATE_MISMATCH: OAuth callback state verification failed');
  }
  const code = parsed.searchParams.get('code');
  if (!code) {
    throw new Error('OAUTH_CODE_MISSING: Authorization code missing in callback');
  }
  return { code };
}

/** 使用授权码交换令牌（强制携带 RFC 8707 `resource` 与 PKCE `code_verifier`）。 */
export async function exchangeOAuthCode(input: {
  readonly discovery: OAuthDiscoveryResult;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly redirectUri: string;
  readonly code: string;
  readonly codeVerifier: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<McpOAuthTokenPayload> {
  const fetchFn = input.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    code_verifier: input.codeVerifier,
    resource: input.discovery.resource,
  });
  if (input.clientSecret) body.set('client_secret', input.clientSecret);
  const res = await fetchFn(input.discovery.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  });
  if (!res.ok) {
    throw await parseTokenError(res);
  }
  const data = (await res.json()) as {
    access_token?: string;
    token_type?: string;
    expires_in?: number;
    refresh_token?: string;
    scope?: string;
  };
  if (!data.access_token) throw new Error('OAUTH_TOKEN_EXCHANGE_FAILED: missing access_token');
  return {
    accessToken: data.access_token,
    tokenType: data.token_type ?? 'Bearer',
    ...(typeof data.expires_in === 'number'
      ? { expiresAt: Date.now() + data.expires_in * 1000 }
      : {}),
    ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
    ...(data.scope ? { scope: data.scope } : {}),
    clientId: input.clientId,
    ...(input.clientSecret ? { clientSecret: input.clientSecret } : {}),
    tokenEndpoint: input.discovery.tokenEndpoint,
  };
}

/**
 * 使用 `refresh_token` 向原授权服务器刷新 OAuth 2.1 访问令牌（RFC 6749 §6 + RFC 8707 `resource` 绑定）。
 *
 * 失败边界：HTTP 非 2xx 或响应缺少 `access_token` 时抛出 `OAUTH_TOKEN_REFRESH_FAILED`。
 */
export async function refreshOAuthToken(input: {
  readonly tokenEndpoint: string;
  readonly refreshToken: string;
  readonly resource: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly scope?: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<McpOAuthTokenPayload> {
  const fetchFn = input.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: input.refreshToken,
    resource: input.resource,
  });
  if (input.clientId) body.set('client_id', input.clientId);
  if (input.clientSecret) body.set('client_secret', input.clientSecret);
  if (input.scope) body.set('scope', input.scope);

  const res = await fetchFn(input.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  });
  if (!res.ok) {
    throw await parseTokenError(res);
  }
  const data = (await res.json()) as {
    access_token?: string;
    token_type?: string;
    expires_in?: number;
    refresh_token?: string;
    scope?: string;
  };
  if (!data.access_token) throw new Error('OAUTH_TOKEN_REFRESH_FAILED: missing access_token');
  const nextRefresh = data.refresh_token ?? input.refreshToken;
  const nextScope = data.scope ?? input.scope;
  return {
    accessToken: data.access_token,
    tokenType: data.token_type ?? 'Bearer',
    ...(typeof data.expires_in === 'number'
      ? { expiresAt: Date.now() + data.expires_in * 1000 }
      : {}),
    ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
    ...(nextScope ? { scope: nextScope } : {}),
    ...(input.clientId ? { clientId: input.clientId } : {}),
    ...(input.clientSecret ? { clientSecret: input.clientSecret } : {}),
    tokenEndpoint: input.tokenEndpoint,
  };
}

/** 启动 `127.0.0.1:<callbackPort ?? 0>` 临时回环回调服务，接收一次合法回调后自动关闭端口。 */
export async function startLoopbackCallbackServer(options: {
  readonly expectedState: string;
  readonly callbackPort?: number;
  readonly timeoutMs?: number;
}): Promise<{
  readonly redirectUri: string;
  readonly waitForCode: () => Promise<{ readonly code: string }>;
  readonly close: () => void;
}> {
  let consumed = false;
  let resolveCode!: (value: { readonly code: string }) => void;
  let rejectCode!: (err: Error) => void;
  const codePromise = new Promise<{ readonly code: string }>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = http.createServer((req, res) => {
    if (consumed) {
      res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Authorization callback already consumed.');
      return;
    }
    const url = req.url ?? '/';
    try {
      const result = validateOAuthCallbackParams(`http://127.0.0.1${url}`, options.expectedState);
      consumed = true;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<html><body><h2>Kapibala authorization complete. You may close this tab.</h2></body></html>',
      );
      resolveCode(result);
      server.close();
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err instanceof Error ? err.message : 'Invalid callback');
      consumed = true;
      rejectCode(err instanceof Error ? err : new Error(String(err)));
      server.close();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.callbackPort ?? 0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
  const timer = setTimeout(() => {
    if (!consumed) {
      consumed = true;
      server.close();
      rejectCode(new Error('OAUTH_CALLBACK_TIMEOUT: Authorization timed out'));
    }
  }, options.timeoutMs ?? 300_000);

  return {
    redirectUri,
    waitForCode: () => codePromise.finally(() => clearTimeout(timer)),
    close: () => {
      clearTimeout(timer);
      server.close();
    },
  };
}
