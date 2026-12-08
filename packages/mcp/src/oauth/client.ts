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
  const res = await fetchFn(input.discovery.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  });
  if (!res.ok) {
    throw new Error(`OAUTH_TOKEN_EXCHANGE_FAILED: HTTP ${res.status}`);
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
    tokenEndpoint: input.discovery.tokenEndpoint,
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
