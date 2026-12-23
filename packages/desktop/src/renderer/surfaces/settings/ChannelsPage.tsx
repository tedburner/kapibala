import { useCallback, useEffect, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import { Badge, Button } from '../../ui/index.js';

type ChannelsStatus = Output<'channels.status'>;

/** 外部 IM 机器人通道（飞书长连接 / Slack Socket Mode）设置页 Props。 */
export interface ChannelsPageProps {
  readonly hostDown: boolean;
  readonly report?: (message: string) => void;
}

/**
 * 外部 IM 通道配置页：全部采用零公网 URL 的出站长连接（飞书 WS / Slack Socket Mode），
 * 凭据写入 `0600` 权限 `~/.kapibala/channels.json`，渲染层绝不回显明文密钥。
 */
export function ChannelsPage({ hostDown, report }: ChannelsPageProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [status, setStatus] = useState<ChannelsStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const [feishuEnabled, setFeishuEnabled] = useState(false);
  const [feishuAppId, setFeishuAppId] = useState('');
  const [feishuAppSecret, setFeishuAppSecret] = useState('');
  const [feishuBotId, setFeishuBotId] = useState('');
  const [feishuOwner, setFeishuOwner] = useState('');
  const [feishuChats, setFeishuChats] = useState('');
  const [feishuWorkspace, setFeishuWorkspace] = useState('');

  const [slackEnabled, setSlackEnabled] = useState(false);
  const [slackBotToken, setSlackBotToken] = useState('');
  const [slackAppToken, setSlackAppToken] = useState('');
  const [slackBotId, setSlackBotId] = useState('');
  const [slackOwner, setSlackOwner] = useState('');
  const [slackChats, setSlackChats] = useState('');
  const [slackWorkspace, setSlackWorkspace] = useState('');

  const reload = useCallback(async () => {
    try {
      const res = await window.kapibala.v0115.channelsStatus();
      setStatus(res);
      setFeishuEnabled(res.feishu.enabled);
      setFeishuAppId(res.feishu.appId ?? '');
      setFeishuBotId(res.feishu.botUserId ?? '');
      setFeishuOwner(res.feishu.ownerUserId ?? '');
      setFeishuChats((res.feishu.enabledChatIds ?? []).join(', '));
      setFeishuWorkspace(res.feishu.workspaceRoot ?? '');
      setSlackEnabled(res.slack.enabled);
      setSlackBotId(res.slack.botUserId ?? '');
      setSlackOwner(res.slack.ownerUserId ?? '');
      setSlackChats((res.slack.enabledChatIds ?? []).join(', '));
      setSlackWorkspace(res.slack.workspaceRoot ?? '');
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    }
  }, [report]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const saveFeishu = async () => {
    setBusy(true);
    try {
      const next = await window.kapibala.v0115.saveChannel({
        channel: 'feishu',
        enabled: feishuEnabled,
        appId: feishuAppId.trim(),
        ...(feishuAppSecret.trim() ? { appSecret: feishuAppSecret.trim() } : {}),
        botUserId: feishuBotId.trim(),
        ownerUserId: feishuOwner.trim(),
        enabledChatIds: feishuChats
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean),
        workspaceRoot: feishuWorkspace.trim() || undefined,
      });
      setStatus(next);
      setFeishuAppSecret('');
      report?.(isEn ? 'Feishu bridge settings saved.' : '飞书机器人桥接配置已保存。');
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const saveSlack = async () => {
    setBusy(true);
    try {
      const next = await window.kapibala.v0115.saveChannel({
        channel: 'slack',
        enabled: slackEnabled,
        ...(slackBotToken.trim() ? { botToken: slackBotToken.trim() } : {}),
        ...(slackAppToken.trim() ? { appToken: slackAppToken.trim() } : {}),
        botUserId: slackBotId.trim(),
        ownerUserId: slackOwner.trim(),
        enabledChatIds: slackChats
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean),
        workspaceRoot: slackWorkspace.trim() || undefined,
      });
      setStatus(next);
      setSlackBotToken('');
      setSlackAppToken('');
      report?.(isEn ? 'Slack Socket Mode settings saved.' : 'Slack Socket Mode 桥接配置已保存。');
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="kpbl-settings-stack" data-testid="settings-channels-page">
      <section className="kpbl-settings-section">
        <div className="kpbl-settings-section-head">
          <h3>
            {isEn ? 'Feishu / Lark Bot (Long Connection)' : '飞书 / Lark 机器人（官方出站长连接）'}
          </h3>
          <Badge tone={status?.feishu.connected ? 'success' : 'neutral'}>
            {status?.feishu.connected ? (isEn ? 'Connected' : '已连接') : isEn ? 'Idle' : '未连接'}
          </Badge>
        </div>
        <label className="kpbl-check-row">
          <input
            type="checkbox"
            checked={feishuEnabled}
            disabled={hostDown}
            onChange={(e) => setFeishuEnabled(e.target.checked)}
          />
          <span>{isEn ? 'Enable Feishu bridge' : '启用飞书长连接桥接（零公网 URL）'}</span>
        </label>
        <div className="kpbl-inline-form">
          <input
            className="kpbl-input"
            value={feishuAppId}
            onChange={(e) => setFeishuAppId(e.target.value)}
            placeholder="App ID (cli_...)"
          />
          <input
            className="kpbl-input"
            type="password"
            value={feishuAppSecret}
            onChange={(e) => setFeishuAppSecret(e.target.value)}
            placeholder={
              status?.feishu.configured
                ? isEn
                  ? '•••••••• (leave blank to keep)'
                  : '•••••••• (留空保持不变)'
                : 'App Secret'
            }
          />
          <input
            className="kpbl-input"
            value={feishuBotId}
            onChange={(e) => setFeishuBotId(e.target.value)}
            placeholder="Bot open_id"
          />
          <input
            className="kpbl-input"
            value={feishuOwner}
            onChange={(e) => setFeishuOwner(e.target.value)}
            placeholder="Owner open_id"
          />
          <input
            className="kpbl-input"
            value={feishuChats}
            onChange={(e) => setFeishuChats(e.target.value)}
            placeholder={isEn ? 'Enabled chat IDs' : '允许接入的群 chat_id（逗号分隔）'}
          />
          <input
            className="kpbl-input"
            value={feishuWorkspace}
            onChange={(e) => setFeishuWorkspace(e.target.value)}
            placeholder={isEn ? 'Default workspace root (optional)' : '默认工作区路径（可选）'}
          />
        </div>
        {status?.feishu.lastError ? (
          <p className="kpbl-settings-error">{status.feishu.lastError}</p>
        ) : null}
        <div className="kpbl-settings-actions">
          <Button variant="solid" disabled={hostDown || busy} onClick={() => void saveFeishu()}>
            {isEn ? 'Save Feishu' : '保存飞书配置'}
          </Button>
        </div>
      </section>

      <section className="kpbl-settings-section">
        <div className="kpbl-settings-section-head">
          <h3>{isEn ? 'Slack Bot (Socket Mode)' : 'Slack 机器人（Socket Mode 零公网暴露）'}</h3>
          <Badge tone={status?.slack.connected ? 'success' : 'neutral'}>
            {status?.slack.connected ? (isEn ? 'Connected' : '已连接') : isEn ? 'Idle' : '未连接'}
          </Badge>
        </div>
        <label className="kpbl-check-row">
          <input
            type="checkbox"
            checked={slackEnabled}
            disabled={hostDown}
            onChange={(e) => setSlackEnabled(e.target.checked)}
          />
          <span>{isEn ? 'Enable Slack Socket Mode bridge' : '启用 Slack Socket Mode 桥接'}</span>
        </label>
        <div className="kpbl-inline-form">
          <input
            className="kpbl-input"
            type="password"
            value={slackBotToken}
            onChange={(e) => setSlackBotToken(e.target.value)}
            placeholder={
              status?.slack.configured
                ? isEn
                  ? 'xoxb-•••• (leave blank to keep)'
                  : 'xoxb-•••• (留空保持不变)'
                : 'Bot Token (xoxb-...)'
            }
          />
          <input
            className="kpbl-input"
            type="password"
            value={slackAppToken}
            onChange={(e) => setSlackAppToken(e.target.value)}
            placeholder={
              status?.slack.configured
                ? isEn
                  ? 'xapp-•••• (leave blank to keep)'
                  : 'xapp-•••• (留空保持不变)'
                : 'App Token (xapp-...)'
            }
          />
          <input
            className="kpbl-input"
            value={slackBotId}
            onChange={(e) => setSlackBotId(e.target.value)}
            placeholder="Bot User/App ID (U.../B...)"
          />
          <input
            className="kpbl-input"
            value={slackOwner}
            onChange={(e) => setSlackOwner(e.target.value)}
            placeholder="Owner Slack User ID (U...)"
          />
          <input
            className="kpbl-input"
            value={slackChats}
            onChange={(e) => setSlackChats(e.target.value)}
            placeholder={isEn ? 'Enabled channel IDs' : '允许接入的频道 ID（逗号分隔）'}
          />
          <input
            className="kpbl-input"
            value={slackWorkspace}
            onChange={(e) => setSlackWorkspace(e.target.value)}
            placeholder={isEn ? 'Default workspace root (optional)' : '默认工作区路径（可选）'}
          />
        </div>
        {status?.slack.lastError ? (
          <p className="kpbl-settings-error">{status.slack.lastError}</p>
        ) : null}
        <div className="kpbl-settings-actions">
          <Button variant="solid" disabled={hostDown || busy} onClick={() => void saveSlack()}>
            {isEn ? 'Save Slack' : '保存 Slack 配置'}
          </Button>
        </div>
      </section>
    </div>
  );
}
