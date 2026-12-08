import { Button } from '../../ui/index.js';

export interface McpOAuthActionButtonsProps {
  readonly serverName: string;
  readonly url?: string;
  readonly disabled: boolean;
}

/** 远程 Streamable HTTP MCP 卡片上的 OAuth 2.1「登录 / 退出登录」动作组。 */
export function McpOAuthActionButtons({ serverName, url, disabled }: McpOAuthActionButtonsProps) {
  if (!url) return null;
  return (
    <>
      <Button
        variant="outline"
        size="xs"
        aria-label={`OAuth 登录 ${serverName}`}
        disabled={disabled}
        onClick={() => {
          if (typeof window === 'undefined' || !window.kapibala?.mcpOAuth) return;
          void window.kapibala.mcpOAuth
            .login({ serverKey: serverName, endpointUrl: url })
            .then((res) => window.kapibala?.app.openExternal(res.authorizeUrl))
            .catch(() => {});
        }}
      >
        登录
      </Button>
      <Button
        variant="ghost"
        size="xs"
        aria-label={`退出登录 ${serverName}`}
        disabled={disabled}
        onClick={() => {
          if (typeof window === 'undefined' || !window.kapibala?.mcpOAuth) return;
          void window.kapibala.mcpOAuth
            .logout({ serverKey: serverName, endpointUrl: url })
            .catch(() => {});
        }}
      >
        退出登录
      </Button>
    </>
  );
}
