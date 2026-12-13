import { useI18n } from '../../i18n.js';
import { Badge, Button, SettingRow, SettingSection, StatusDot, TextField } from '../../ui/index.js';
import { phaseLabelKey, phaseStatus, useRemoteHosts } from './useRemoteHosts.js';

/**
 * 设置中心「连接其他电脑」：粘贴邀请、查看配对记录、打开远程窗口。
 * 前置约束：配对握手可能是异步的（需对方本机确认），因此列表只以主进程推送为准，
 *   不在页面上维护「已配对」的乐观状态。
 * 失败边界：链接解析与握手失败都以页面内错误呈现，配对记录保留，用户可以重试或移除。
 */
export function RemoteHostsSection({ active = true }: { readonly active?: boolean }) {
  const { t } = useI18n();
  const { list, link, setLink, pairingBusy, error, setError, pending, run, pair } =
    useRemoteHosts(active);

  return (
    <SettingSection title={t('remote.hostsSection')} description={t('remote.hostsDesc')}>
      <SettingRow
        align="start"
        title={t('remote.hostsPlaceholder')}
        control={
          <span className="kpbl-row-title-line">
            <TextField
              aria-label={t('remote.hostsPlaceholder')}
              mono
              value={link}
              placeholder="kapibala://pair?host=…"
              onChange={(event) => setLink(event.target.value)}
            />
            <Button
              variant="solid"
              size="sm"
              loading={pending === 'pair'}
              disabled={pairingBusy || !!pending || link.trim().length === 0}
              onClick={pair}
            >
              {t('remote.hostsPair')}
            </Button>
          </span>
        }
      />
      {error ? (
        <SettingRow
          title={t('remote.actionFailed', { message: error })}
          control={
            <Button variant="ghost" size="xs" onClick={() => setError('')}>
              {t('settings.dismissError')}
            </Button>
          }
        />
      ) : null}
      {list.hosts.length === 0 ? (
        <SettingRow title={t('remote.hostsEmpty')} />
      ) : (
        list.hosts.map((host) => (
          <SettingRow
            key={host.hostId}
            align="start"
            title={
              <span className="kpbl-row-title-line">
                <span>{host.name}</span>
                <StatusDot status={phaseStatus(host)} label={t(phaseLabelKey(host))} showLabel />
                {host.windowOpen ? <Badge>{t('remote.hostsOpen')}</Badge> : null}
              </span>
            }
            description={
              <span className="flex flex-col gap-1">
                <code className="kpbl-mono-inline">{host.url}</code>
                <code className="kpbl-mono-inline">{host.fingerprint}</code>
                <span className="kpbl-remote-message-state">
                  {host.reason
                    ? t('remote.hostsReason', { reason: host.reason })
                    : host.lastSeenAt
                      ? t('remote.hostsLastSeen', {
                          time: new Date(host.lastSeenAt).toLocaleString(),
                        })
                      : t('remote.hostsNeverConnected')}
                </span>
              </span>
            }
            control={
              <span className="kpbl-row-title-line">
                <Button
                  variant="solid"
                  disabled={host.provisional}
                  size="xs"
                  onClick={() =>
                    void run(`open:${host.hostId}`, (bridge) => bridge.openWindow(host.hostId))
                  }
                >
                  {t('remote.hostsOpen')}
                </Button>
                <Button
                  variant="outline"
                  disabled={host.provisional}
                  size="xs"
                  loading={pending === `retry:${host.hostId}`}
                  onClick={() =>
                    void run(`retry:${host.hostId}`, (bridge) => bridge.connectHost(host.hostId))
                  }
                >
                  {t('remote.hostsRetry')}
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  loading={pending === `forget:${host.hostId}`}
                  onClick={() =>
                    void run(`forget:${host.hostId}`, (bridge) => bridge.forgetHost(host.hostId))
                  }
                >
                  {t('remote.hostsForget')}
                </Button>
              </span>
            }
          />
        ))
      )}
    </SettingSection>
  );
}
