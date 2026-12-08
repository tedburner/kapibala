import {
  McpOAuthCredentialStore,
  buildOAuthAuthorizeUrl,
  discoverMcpOAuth,
  exchangeOAuthCode,
  generatePkceAndState,
  startLoopbackCallbackServer,
} from '@kiturone/kapibala-mcp';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandContext } from './dispatcher.js';

/**
 * 处理 `/mcp auth <server> <url> [--client-id <id>] [--callback-port <port>] [--reauth]`
 * 与 `/mcp logout <server> <url>` 子命令。
 */
export async function handleMcpOAuthSubcommand(
  subCommand: 'auth' | 'logout',
  args: readonly string[],
  ctx: CommandContext,
): Promise<void> {
  const out = resolveCommandOutput(ctx);
  const serverKey = args[0]?.trim();
  const endpointUrl = args[1]?.trim();
  if (!serverKey || !endpointUrl) {
    out.log(
      subCommand === 'auth'
        ? '用法: /mcp auth <server> <https://endpoint> [--client-id <id>] [--callback-port <port>] [--reauth]'
        : '用法: /mcp logout <server> <https://endpoint>',
    );
    return;
  }

  const store = new McpOAuthCredentialStore();
  if (subCommand === 'logout') {
    const removed = store.delete(serverKey, endpointUrl);
    out.log(
      removed
        ? `已清理 ${serverKey} 的本地 OAuth 凭据。`
        : `未找到 ${serverKey} 的本地 OAuth 凭据。`,
    );
    return;
  }

  const clientIdIdx = args.indexOf('--client-id');
  const portIdx = args.indexOf('--callback-port');
  const clientId = clientIdIdx >= 0 ? args[clientIdIdx + 1] : undefined;
  const callbackPort = portIdx >= 0 ? Number(args[portIdx + 1]) : undefined;
  const allowOverwriteDesktop = args.includes('--reauth');

  const discovery = await discoverMcpOAuth({
    mcpEndpointUrl: endpointUrl,
    staticConfig: {
      ...(clientId ? { clientId } : {}),
      ...(callbackPort && Number.isInteger(callbackPort) ? { callbackPort } : {}),
    },
  });
  const effectiveClientId = clientId ?? 'kapibala-cli';
  const { codeVerifier, codeChallenge, state } = generatePkceAndState();
  const callback = await startLoopbackCallbackServer({
    expectedState: state,
    ...(callbackPort && Number.isInteger(callbackPort) ? { callbackPort } : {}),
  });
  try {
    const authUrl = buildOAuthAuthorizeUrl({
      discovery,
      clientId: effectiveClientId,
      redirectUri: callback.redirectUri,
      codeChallenge,
      state,
    });
    out.log(`请在浏览器中打开以下链接完成 ${serverKey} 授权：\n${authUrl}`);
    const { code } = await callback.waitForCode();
    const tokens = await exchangeOAuthCode({
      discovery,
      clientId: effectiveClientId,
      redirectUri: callback.redirectUri,
      code,
      codeVerifier,
    });
    store.save(
      serverKey,
      endpointUrl,
      { issuer: discovery.issuer, tokens },
      { allowOverwriteDesktop },
    );
    out.log(`已完成 ${serverKey} 的 OAuth 2.1 授权并安全落盘。`);
  } finally {
    callback.close();
  }
}
