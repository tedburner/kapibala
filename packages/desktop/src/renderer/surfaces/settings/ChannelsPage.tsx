import { useCallback, useEffect, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import {
  Button,
  SecretField,
  SettingRow,
  SettingSection,
  Switch,
  TextField,
} from '../../ui/index.js';
import {
  ChannelCommonFields,
  ChannelStatusActions,
  parseChannelIdList,
  resolveChannelBadge,
} from './ChannelSectionParts.js';

type ChannelsStatus = Output<'channels.status'>;

/** 外部 IM 机器人通道（飞书长连接 / Slack Socket Mode）设置页 Props。 */
export interface ChannelsPageProps {
  readonly hostDown: boolean;
  readonly report?: (message: string) => void;
}

const STATUS_POLL_INTERVAL_MS = 4_000;

/**
 * 外部 IM 通道配置页：全部采用零公网 URL 的出站长连接（飞书 WS / Slack Socket Mode），
 * 凭据写入 `0600` 权限 `~/.kapibala/channels.json`，渲染层绝不回显明文密钥。
 */
export function ChannelsPage({ hostDown, report }: ChannelsPageProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [status, setStatus] = useState<ChannelsStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const [feishu, setFeishu] = useState({
    enabled: false,
    appId: '',
    appSecret: '',
    botId: '',
    owner: '',
    chats: '',
    workspace: '',
  });
  const [feishuError, setFeishuError] = useState<string | null>(null);

  const [slack, setSlack] = useState({
    enabled: false,
    botToken: '',
    appToken: '',
    botId: '',
    owner: '',
    chats: '',
    workspace: '',
  });
  const [slackError, setSlackError] = useState<string | null>(null);

  const reloadAll = useCallback(async () => {
    try {
      const res = await window.kapibala.v0115.channelsStatus();
      setStatus(res);
      setFeishu((prev) => ({
        ...prev,
        enabled: res.feishu.enabled,
        appId: res.feishu.appId ?? '',
        botId: res.feishu.botUserId ?? '',
        owner: res.feishu.ownerUserId ?? '',
        chats: (res.feishu.enabledChatIds ?? []).join(', '),
        workspace: res.feishu.workspaceRoot ?? '',
      }));
      setSlack((prev) => ({
        ...prev,
        enabled: res.slack.enabled,
        botId: res.slack.botUserId ?? '',
        owner: res.slack.ownerUserId ?? '',
        chats: (res.slack.enabledChatIds ?? []).join(', '),
        workspace: res.slack.workspaceRoot ?? '',
      }));
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    }
  }, [report]);

  // 仅同步连接态与最近错误，绝不覆盖用户正在编辑的表单字段。
  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await window.kapibala.v0115.channelsStatus());
    } catch {
      // 定时状态刷新失败静默忽略，等待下个周期重试
    }
  }, []);

  useEffect(() => {
    void reloadAll();
  }, [reloadAll]);

  useEffect(() => {
    if (hostDown) return;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshStatus();
    }, STATUS_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hostDown, refreshStatus]);

  const pickWorkspace = async (onPick: (root: string) => void) => {
    if (typeof window === 'undefined' || !window.kapibala?.workspace?.pick) return;
    try {
      const picked = await window.kapibala.workspace.pick();
      if (picked?.root) onPick(picked.root);
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    }
  };

  const saveFeishu = async () => {
    if (feishu.enabled) {
      if (!feishu.appId.trim()) {
        setFeishuError(
          isEn
            ? 'App ID is required when Feishu bridge is enabled.'
            : '启用飞书桥接前必须填写 App ID。',
        );
        return;
      }
      if (!feishu.appSecret.trim() && !status?.feishu.configured) {
        setFeishuError(
          isEn
            ? 'App Secret is required for initial Feishu setup.'
            : '首次启用飞书桥接前必须填写 App Secret。',
        );
        return;
      }
    }
    setFeishuError(null);
    setBusy(true);
    try {
      const next = await window.kapibala.v0115.saveChannel({
        channel: 'feishu',
        enabled: feishu.enabled,
        appId: feishu.appId.trim(),
        ...(feishu.appSecret.trim() ? { appSecret: feishu.appSecret.trim() } : {}),
        botUserId: feishu.botId.trim(),
        ownerUserId: feishu.owner.trim(),
        enabledChatIds: parseChannelIdList(feishu.chats),
        workspaceRoot: feishu.workspace.trim(),
      });
      setStatus(next);
      setFeishu((prev) => ({ ...prev, appSecret: '' }));
      report?.(isEn ? 'Feishu bridge settings saved.' : '飞书机器人桥接配置已保存。');
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const saveSlack = async () => {
    if (slack.enabled && !status?.slack.configured) {
      if (!slack.botToken.trim() || !slack.appToken.trim()) {
        setSlackError(
          isEn
            ? 'Both Bot Token (xoxb-) and App Token (xapp-) are required for initial Slack setup.'
            : '首次启用 Slack Socket Mode 前必须同时填写 Bot Token（xoxb-）与 App Token（xapp-）。',
        );
        return;
      }
    }
    setSlackError(null);
    setBusy(true);
    try {
      const next = await window.kapibala.v0115.saveChannel({
        channel: 'slack',
        enabled: slack.enabled,
        ...(slack.botToken.trim() ? { botToken: slack.botToken.trim() } : {}),
        ...(slack.appToken.trim() ? { appToken: slack.appToken.trim() } : {}),
        botUserId: slack.botId.trim(),
        ownerUserId: slack.owner.trim(),
        enabledChatIds: parseChannelIdList(slack.chats),
        workspaceRoot: slack.workspace.trim(),
      });
      setStatus(next);
      setSlack((prev) => ({ ...prev, botToken: '', appToken: '' }));
      report?.(isEn ? 'Slack Socket Mode settings saved.' : 'Slack Socket Mode 桥接配置已保存。');
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const feishuBadge = resolveChannelBadge(status?.feishu, isEn);
  const slackBadge = resolveChannelBadge(status?.slack, isEn);
  const keepSecretHint = isEn
    ? 'Configured. Leave blank to keep existing secret.'
    : '已配置；留空保存将保持原密钥不变。';

  return (
    <div className="kpbl-settings-stack" data-testid="settings-channels-page">
      <SettingSection
        title={isEn ? 'Feishu / Lark Bot' : '飞书 / Lark 机器人'}
        description={
          isEn
            ? 'Outbound WebSocket long connection with zero public URL exposure. Credentials are stored locally with 0600 permissions.'
            : '官方出站长连接（零公网 URL 暴露）；凭据仅存本机 0600 权限文件，不回显明文密钥。'
        }
        actions={
          <ChannelStatusActions
            badge={feishuBadge}
            disabled={hostDown || busy}
            label={isEn ? 'Refresh' : '刷新状态'}
            onRefresh={() => void refreshStatus()}
          />
        }
      >
        <SettingRow
          title={isEn ? 'Enable Feishu Bridge' : '启用飞书长连接桥接'}
          description={
            isEn
              ? 'Connect to Feishu Open Platform and route allowed chats to Kapibala.'
              : '开启后自动建立飞书出站长连接，仅响应白名单群与授权成员。'
          }
          control={
            <Switch
              aria-label={isEn ? 'Enable Feishu Bridge' : '启用飞书长连接桥接'}
              checked={feishu.enabled}
              disabled={hostDown}
              onCheckedChange={(checked) => {
                setFeishu((p) => ({ ...p, enabled: checked }));
                if (!checked) setFeishuError(null);
              }}
            />
          }
        />

        <div className="kpbl-setting-body">
          <div className="kpbl-form-grid-2">
            <TextField
              label="App ID"
              mono
              value={feishu.appId}
              disabled={hostDown}
              onValueChange={(appId) => {
                setFeishu((p) => ({ ...p, appId }));
                setFeishuError(null);
              }}
              placeholder="cli_..."
            />
            <SecretField
              label="App Secret"
              value={feishu.appSecret}
              disabled={hostDown}
              onValueChange={(appSecret) => {
                setFeishu((p) => ({ ...p, appSecret }));
                setFeishuError(null);
              }}
              description={status?.feishu.configured ? keepSecretHint : undefined}
              placeholder={status?.feishu.configured ? '••••••••' : 'App Secret'}
            />
            <ChannelCommonFields
              isEn={isEn}
              hostDown={hostDown}
              botLabel={isEn ? 'Bot open_id' : '机器人 open_id'}
              botPlaceholder="ou_..."
              ownerLabel={isEn ? 'Owner open_id' : '所有者 open_id'}
              ownerPlaceholder="ou_..."
              chatsLabel={isEn ? 'Allowed Chat IDs' : '允许接入的群 chat_id'}
              chatsPlaceholder="oc_xxx, oc_yyy"
              botId={feishu.botId}
              owner={feishu.owner}
              chats={feishu.chats}
              workspace={feishu.workspace}
              onBotId={(botId) => setFeishu((p) => ({ ...p, botId }))}
              onOwner={(owner) => setFeishu((p) => ({ ...p, owner }))}
              onChats={(chats) => setFeishu((p) => ({ ...p, chats }))}
              onWorkspace={(workspace) => setFeishu((p) => ({ ...p, workspace }))}
              onPickWorkspace={() =>
                void pickWorkspace((workspace) => setFeishu((p) => ({ ...p, workspace })))
              }
            />
          </div>
          {feishuError ? <p className="kpbl-settings-error">{feishuError}</p> : null}
          {status?.feishu.lastError ? (
            <p className="kpbl-settings-error">{status.feishu.lastError}</p>
          ) : null}
          <div className="kpbl-settings-actions">
            <Button variant="solid" disabled={hostDown || busy} onClick={() => void saveFeishu()}>
              {isEn ? 'Save Feishu' : '保存飞书配置'}
            </Button>
          </div>
        </div>
      </SettingSection>

      <SettingSection
        title={isEn ? 'Slack Bot (Socket Mode)' : 'Slack 机器人（Socket Mode）'}
        description={
          isEn
            ? 'Socket Mode outbound connection requiring both Bot Token and App-Level Token.'
            : '基于 Socket Mode 的零公网暴露连接，需要配置 Bot Token 与 App-Level Token。'
        }
        actions={
          <ChannelStatusActions
            badge={slackBadge}
            disabled={hostDown || busy}
            label={isEn ? 'Refresh' : '刷新状态'}
            onRefresh={() => void refreshStatus()}
          />
        }
      >
        <SettingRow
          title={isEn ? 'Enable Slack Socket Mode Bridge' : '启用 Slack Socket Mode 桥接'}
          description={
            isEn
              ? 'Connect to Slack Socket Mode and handle mentions or direct messages from allowed channels.'
              : '开启后自动建立 Slack 出站长连接，仅响应授权频道与所有者。'
          }
          control={
            <Switch
              aria-label={isEn ? 'Enable Slack Socket Mode Bridge' : '启用 Slack Socket Mode 桥接'}
              checked={slack.enabled}
              disabled={hostDown}
              onCheckedChange={(checked) => {
                setSlack((p) => ({ ...p, enabled: checked }));
                if (!checked) setSlackError(null);
              }}
            />
          }
        />

        <div className="kpbl-setting-body">
          <div className="kpbl-form-grid-2">
            <SecretField
              label="Bot Token (xoxb-)"
              value={slack.botToken}
              disabled={hostDown}
              onValueChange={(botToken) => {
                setSlack((p) => ({ ...p, botToken }));
                setSlackError(null);
              }}
              description={status?.slack.configured ? keepSecretHint : undefined}
              placeholder={status?.slack.configured ? 'xoxb-••••' : 'xoxb-...'}
            />
            <SecretField
              label="App Token (xapp-)"
              value={slack.appToken}
              disabled={hostDown}
              onValueChange={(appToken) => {
                setSlack((p) => ({ ...p, appToken }));
                setSlackError(null);
              }}
              description={status?.slack.configured ? keepSecretHint : undefined}
              placeholder={status?.slack.configured ? 'xapp-••••' : 'xapp-...'}
            />
            <ChannelCommonFields
              isEn={isEn}
              hostDown={hostDown}
              botLabel={isEn ? 'Bot User / App ID' : '机器人 User / App ID'}
              botPlaceholder="U... / B..."
              ownerLabel={isEn ? 'Owner Slack User ID' : '所有者 Slack User ID'}
              ownerPlaceholder="U..."
              chatsLabel={isEn ? 'Allowed Channel IDs' : '允许接入的频道 ID'}
              chatsPlaceholder="C01234567, C89012345"
              botId={slack.botId}
              owner={slack.owner}
              chats={slack.chats}
              workspace={slack.workspace}
              onBotId={(botId) => setSlack((p) => ({ ...p, botId }))}
              onOwner={(owner) => setSlack((p) => ({ ...p, owner }))}
              onChats={(chats) => setSlack((p) => ({ ...p, chats }))}
              onWorkspace={(workspace) => setSlack((p) => ({ ...p, workspace }))}
              onPickWorkspace={() =>
                void pickWorkspace((workspace) => setSlack((p) => ({ ...p, workspace })))
              }
            />
          </div>
          {slackError ? <p className="kpbl-settings-error">{slackError}</p> : null}
          {status?.slack.lastError ? (
            <p className="kpbl-settings-error">{status.slack.lastError}</p>
          ) : null}
          <div className="kpbl-settings-actions">
            <Button variant="solid" disabled={hostDown || busy} onClick={() => void saveSlack()}>
              {isEn ? 'Save Slack' : '保存 Slack 配置'}
            </Button>
          </div>
        </div>
      </SettingSection>
    </div>
  );
}
