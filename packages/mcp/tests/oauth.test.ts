import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  McpOAuthCredentialStore,
  assertSafeDiscoveryUrl,
  buildOAuthAuthorizeUrl,
  createOAuthMcpFetch,
  discoverMcpOAuth,
  exchangeOAuthCode,
  generatePkceAndState,
  validateOAuthCallbackParams,
} from '../src/oauth/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M4 remote MCP OAuth 2.1', () => {
  it('blocks SSRF when public MCP endpoint points discovery to loopback/private IP', () => {
    expect(() =>
      assertSafeDiscoveryUrl(
        'http://127.0.0.1:8080/.well-known/oauth',
        'https://mcp.example.com/rpc',
      ),
    ).toThrow(/OAUTH_SSRF_BLOCKED/);
    expect(() =>
      assertSafeDiscoveryUrl(
        'https://169.254.169.254/latest/meta-data',
        'https://mcp.example.com/rpc',
      ),
    ).toThrow(/OAUTH_SSRF_BLOCKED/);
  });

  it('enforces RFC 9728 -> RFC 8414 §3.3 issuer match, RFC 8707 resource binding, PKCE & state', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource') {
        return new Response(
          JSON.stringify({
            resource: 'https://mcp.example.com/mcp',
            authorization_servers: ['https://auth.example.com'],
            scopes_supported: ['mcp:read'],
          }),
          { status: 200 },
        );
      }
      if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
        return new Response(
          JSON.stringify({
            issuer: 'https://auth.example.com',
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
          }),
          { status: 200 },
        );
      }
      if (url === 'https://auth.example.com/token') {
        return new Response(
          JSON.stringify({
            access_token: 'tok-abc',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'ref-1',
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const discovery = await discoverMcpOAuth({
      mcpEndpointUrl: 'https://mcp.example.com/mcp',
      fetchImpl: mockFetch,
    });
    expect(discovery.issuer).toBe('https://auth.example.com');

    const { codeVerifier, codeChallenge, state } = generatePkceAndState();
    const authUrl = new URL(
      buildOAuthAuthorizeUrl({
        discovery,
        clientId: 'client-1',
        redirectUri: 'http://127.0.0.1:43210/oauth/callback',
        codeChallenge,
        state,
      }),
    );
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('resource')).toBe('https://mcp.example.com/mcp');
    expect(authUrl.searchParams.get('state')).toBe(state);

    expect(() => validateOAuthCallbackParams('?code=abc&state=wrong', state)).toThrow(
      /OAUTH_STATE_MISMATCH/,
    );
    expect(() => validateOAuthCallbackParams(`?error=access_denied&state=${state}`, state)).toThrow(
      /OAUTH_CALLBACK_ERROR/,
    );
    expect(validateOAuthCallbackParams(`?code=good&state=${state}`, state)).toEqual({
      code: 'good',
    });

    const tokens = await exchangeOAuthCode({
      discovery,
      clientId: 'client-1',
      redirectUri: 'http://127.0.0.1:43210/oauth/callback',
      code: 'good',
      codeVerifier,
      fetchImpl: mockFetch,
    });
    expect(tokens.accessToken).toBe('tok-abc');
  });

  it('rejects RFC 8414 §3.3 issuer mismatch during discovery', async () => {
    const evilFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('oauth-protected-resource')) {
        return new Response(
          JSON.stringify({
            resource: 'https://mcp.example.com/mcp',
            authorization_servers: ['https://auth.example.com'],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          issuer: 'https://evil-issuer.example.com',
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token',
        }),
        { status: 200 },
      );
    };
    await expect(
      discoverMcpOAuth({ mcpEndpointUrl: 'https://mcp.example.com/mcp', fetchImpl: evilFetch }),
    ).rejects.toThrow(/OAUTH_ISSUER_MISMATCH/);
  });

  it('protects desktop safeStorage ownership against offline CLI overwrite and runs locked refresh transactions', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-oauth-'));
    tempDirs.push(dir);
    const codec = {
      encrypt: (s: string) => Buffer.from(s, 'utf8').toString('base64'),
      decrypt: (b: string) => Buffer.from(b, 'base64').toString('utf8'),
    };
    const desktopStore = new McpOAuthCredentialStore({ baseDir: dir, safeStorageCodec: codec });
    const cliStore = new McpOAuthCredentialStore({ baseDir: dir });

    desktopStore.save('srv1', 'https://mcp.example.com/mcp', {
      issuer: 'https://auth.example.com',
      tokens: { accessToken: 'desktop-tok', tokenType: 'Bearer', expiresAt: Date.now() + 1000 },
    });

    expect(cliStore.read('srv1', 'https://mcp.example.com/mcp').status).toBe(
      'encrypted_by_desktop',
    );
    expect(() =>
      cliStore.save('srv1', 'https://mcp.example.com/mcp', {
        issuer: 'https://auth.example.com',
        tokens: { accessToken: 'cli-tok', tokenType: 'Bearer' },
      }),
    ).toThrow(/OAUTH_CREDENTIAL_OWNED_BY_DESKTOP/);

    // 跨进程锁刷新事务：Issuer 漂移阻断 & 正常刷新落盘 & 未过期直接复用
    const drift = await desktopStore.withRefreshTransaction(
      'srv1',
      'https://mcp.example.com/mcp',
      'https://other-issuer.example.com',
      async () => ({ accessToken: 'should-not-run', tokenType: 'Bearer' }),
    );
    expect(drift.status).toBe('issuer_changed');

    const refreshed = await desktopStore.withRefreshTransaction(
      'srv1',
      'https://mcp.example.com/mcp',
      'https://auth.example.com',
      async () => ({
        accessToken: 'rotated-tok',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3600_000,
      }),
    );
    expect(refreshed.status).toBe('refreshed');
    expect(refreshed.tokens?.accessToken).toBe('rotated-tok');

    let called = false;
    const reused = await desktopStore.withRefreshTransaction(
      'srv1',
      'https://mcp.example.com/mcp',
      'https://auth.example.com',
      async () => {
        called = true;
        return { accessToken: 'never', tokenType: 'Bearer' };
      },
    );
    expect(reused.status).toBe('reused');
    expect(called).toBe(false);
  });

  it('never replays tools/call on 401 while retrying idempotent tools/list once after refresh', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-oauth-fetch-'));
    tempDirs.push(dir);
    const store = new McpOAuthCredentialStore({ baseDir: dir });
    store.save('srv', 'https://mcp.example.com/mcp', {
      issuer: 'https://auth.example.com',
      tokens: {
        accessToken: 'expired-tok',
        tokenType: 'Bearer',
        refreshToken: 'ref-1',
        expiresAt: Date.now() + 600_000,
      },
    });

    let callAttempts = 0;
    const states: string[] = [];
    const baseFetch: typeof fetch = async (_input, init) => {
      callAttempts += 1;
      const auth = new Headers(init?.headers).get('authorization');
      if (auth === 'Bearer fresh-tok') return new Response('{}', { status: 200 });
      return new Response('unauthorized', {
        status: 401,
        headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example.com/prm"' },
      });
    };

    const wrapped = createOAuthMcpFetch({
      baseFetch,
      serverKey: 'srv',
      resourceUrl: 'https://mcp.example.com/mcp',
      store,
      refreshToken: async () => ({
        accessToken: 'fresh-tok',
        tokenType: 'Bearer',
        refreshToken: 'ref-2',
        expiresAt: Date.now() + 3600_000,
      }),
      onAuthStateChange: (s) => states.push(s),
    });

    // tools/call 遇 401 严禁隐式重放
    const toolCallRes = await wrapped('https://mcp.example.com/mcp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} }),
    });
    expect(toolCallRes.status).toBe(401);
    expect(callAttempts).toBe(1);
    expect(states).toContain('needs_auth');

    // tools/list 遇 401 允许刷新并重试一次
    callAttempts = 0;
    const listRes = await wrapped('https://mcp.example.com/mcp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(listRes.status).toBe(200);
    expect(callAttempts).toBe(2);
  });

  it('refreshOAuthToken exchanges refresh_token and store recovers stale locks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-oauth-refresh-'));
    tempDirs.push(dir);
    const { refreshOAuthToken } = await import('../src/oauth/client.js');

    const refreshed = await refreshOAuthToken({
      tokenEndpoint: 'https://auth.example.com/token',
      refreshToken: 'ref-old',
      resource: 'https://mcp.example.com/mcp',
      clientId: 'kapibala-desktop',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            access_token: 'acc-new',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'ref-new',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    expect(refreshed.accessToken).toBe('acc-new');
    expect(refreshed.refreshToken).toBe('ref-new');

    const store = new McpOAuthCredentialStore({ baseDir: dir });
    store.save('srv', 'https://mcp.example.com/mcp', {
      issuer: 'https://auth.example.com',
      tokens: { accessToken: 'acc-1', tokenType: 'Bearer', refreshToken: 'ref-1', expiresAt: 1 },
    });
    const lockPath = `${store.getCredentialPath('srv', 'https://mcp.example.com/mcp')}.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: 1 }));
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    const tx = await store.withRefreshTransaction(
      'srv',
      'https://mcp.example.com/mcp',
      'https://auth.example.com',
      async () => refreshed,
      { staleLockMs: 5_000, lockWaitMs: 1_000 },
    );
    expect(tx.status).toBe('refreshed');
    expect(tx.tokens?.accessToken).toBe('acc-new');
  });
});
