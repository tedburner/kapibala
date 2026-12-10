/** 远程 Streamable HTTP MCP 可选静态 OAuth 2.1 配置覆盖（兼容不支持 DCR 或要求固定回调端口的商业 IdP）。 */
export interface McpOAuthStaticConfig {
  readonly clientId?: string;
  /** 固定本地回环回调端口；省略时使用 0（OS 随机空闲端口）。 */
  readonly callbackPort?: number;
  /** 显式指定 AS Metadata URL（跳过 RFC 9728 发现，仍须过 HTTPS/SSRF 校验）。 */
  readonly authServerMetadataUrl?: string;
  readonly scopes?: readonly string[];
}

/** MCP 服务器 OAuth 授权状态。 */
export type McpOAuthAuthState = 'authorized' | 'expiring_soon' | 'needs_auth' | 'issuer_changed';

/** 凭据存储信封加密类型；用于明确桌面与 CLI 的凭据所有权边界。 */
export type McpOAuthStorageKind = 'plain' | 'electron-safe-storage';

/** 解密后的 OAuth 令牌载荷。 */
export interface McpOAuthTokenPayload {
  readonly accessToken: string;
  readonly tokenType: string;
  readonly expiresAt?: number;
  readonly refreshToken?: string;
  readonly scope?: string;
  readonly clientId?: string;
  /** DCR 下发的客户端密钥（RFC 7591）；公共客户端省略。 */
  readonly clientSecret?: string;
  readonly tokenEndpoint?: string;
}

/** 持久化在 `~/.kapibala/mcp-oauth/<hash>.json` 的版本化凭据信封。 */
export interface McpOAuthCredentialEnvelope {
  readonly schemaVersion: 1;
  readonly storageKind: McpOAuthStorageKind;
  readonly issuer: string;
  readonly resource: string;
  readonly updatedAt: number;
  /** `plain` 模式下为 JSON 对象；`electron-safe-storage` 模式下为 base64 密文字符串。 */
  readonly payload: McpOAuthTokenPayload | string;
}

/** RFC 9728 Protected Resource Metadata。 */
export interface ProtectedResourceMetadata {
  readonly resource: string;
  readonly authorization_servers?: readonly string[];
  readonly scopes_supported?: readonly string[];
}

/** RFC 8414 / OIDC Authorization Server Metadata。 */
export interface AuthorizationServerMetadata {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly registration_endpoint?: string;
  readonly code_challenge_methods_supported?: readonly string[];
}

/** 完整 OAuth 2.1 发现结果。 */
export interface OAuthDiscoveryResult {
  readonly resource: string;
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string;
  readonly scopes: readonly string[];
}
