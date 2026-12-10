import { useI18n } from '../../i18n.js';
import { Button } from '../../ui/index.js';

export interface McpOAuthActionButtonsProps {
  readonly serverName: string;
  readonly url?: string;
  readonly disabled: boolean;
}

/** 远程 Streamable HTTP MCP 卡片上的 OAuth 2.1「登录 / 退出登录」动作组。 */
export function McpOAuthActionButtons({ serverName, url, disabled }: McpOAuthActionButtonsProps) {
  const { t } = useI18n();
  if (!url) return null;
  return (
    <>
      <Button
        variant="outline"
        size="xs"
        aria-label={t('mcp.oauthLoginAria', { name: serverName })}
        title={t('mcp.oauthStorageHint')}
        disabled={disabled}
        onClick={() => {
          if (typeof window === 'undefined' || !window.kapibala?.mcpOAuth) return;
          void window.kapibala.mcpOAuth
            .login({ serverKey: serverName, endpointUrl: url })
            .then((res) => window.kapibala?.app.openExternal(res.authorizeUrl))
            .catch(() => {});
        }}
      >
        {t('mcp.oauthLogin')}
      </Button>
      <Button
        variant="ghost"
        size="xs"
        aria-label={t('mcp.oauthLogoutAria', { name: serverName })}
        disabled={disabled}
        onClick={() => {
          if (typeof window === 'undefined' || !window.kapibala?.mcpOAuth) return;
          void window.kapibala.mcpOAuth
            .logout({ serverKey: serverName, endpointUrl: url })
            .catch(() => {});
        }}
      >
        {t('mcp.oauthLogout')}
      </Button>
    </>
  );
}
