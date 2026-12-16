import { useI18n } from '../../i18n.js';
import { forgetPendingOperations } from '../../remote/remote-model.js';
import { useShellStore } from '../../stores/index.js';
import { Button, Icon, StatusDot, TextField } from '../../ui/index.js';
import { phaseLabelKey, phaseStatus, useRemoteHosts } from './useRemoteHosts.js';

/**
 * 设置中心「连接其他电脑」可折叠卡片：展示已保存主机、粘贴配对链接、打开远程窗口。
 * 前置约束：配对握手可能是异步的（需对方本机确认），因此列表只以主进程推送为准，
 *   不在页面上维护「已配对」的乐观状态。
 * 失败边界：链接解析与握手失败都以卡片内错误条呈现，配对记录保留，用户可以重试或移除。
 */
export function RemoteHostsSection({ active = true }: { readonly active?: boolean }) {
  const { t } = useI18n();
  const { list, link, setLink, pairingBusy, error, setError, pending, run, pair } =
    useRemoteHosts(active);

  /** 删除失败保持当前选择；删除成功时留在设置页，返回工作台后回到本机。 */
  async function forget(hostId: string): Promise<void> {
    if (!(await run(`forget:${hostId}`, (bridge) => bridge.forgetHost(hostId)))) return;
    forgetPendingOperations(hostId);
    if (useShellStore.getState().activeHostId === hostId)
      useShellStore.setState({ activeHostId: null });
  }

  return (
    <details open className="kpbl-remote-card kpbl-remote-card-disclosure">
      <summary className="kpbl-remote-card-head">
        <span className="kpbl-remote-card-title">
          <Icon name="desktop" size={16} />
          <span>{t('remote.hostsSection')}</span>
        </span>
        <span className="kpbl-remote-card-caret" aria-hidden="true">
          <Icon name="caret-down" size={14} />
        </span>
      </summary>

      <div className="kpbl-remote-hosts-body">
        <p className="kpbl-setting-row-desc">{t('remote.hostsDesc')}</p>

        {list.hosts.length === 0 ? (
          <p className="kpbl-field-hint">{t('remote.hostsEmpty')}</p>
        ) : (
          <div className="kpbl-remote-workspace-list">
            {list.hosts.map((host) => (
              <div key={host.hostId} className="kpbl-remote-host-item">
                <div className="kpbl-remote-device-main">
                  <Icon name="desktop" size={16} />
                  <div className="kpbl-remote-device-info">
                    <span className="kpbl-row-title-line">
                      <span className="kpbl-setting-row-title">{host.name}</span>
                      <StatusDot
                        status={phaseStatus(host)}
                        label={t(phaseLabelKey(host))}
                        showLabel
                      />
                      {host.transport ? (
                        <span className="kpbl-remote-device-meta">
                          {t(
                            host.transport === 'relay'
                              ? 'remote.transportRelay'
                              : host.transport === 'tailnet'
                                ? 'remote.transportTailnet'
                                : 'remote.transportLan',
                          )}
                        </span>
                      ) : null}
                    </span>
                    <span className="kpbl-remote-device-meta">
                      <code className="kpbl-mono-inline">{host.url}</code>
                      {host.reason ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>
                            {host.reason === 'INVITATION_INVALID' && !host.provisional
                              ? t('remote.pairAgain')
                              : t('remote.hostsReason', { reason: host.reason })}
                          </span>
                        </>
                      ) : null}
                    </span>
                  </div>
                </div>

                <div className="kpbl-remote-device-actions">
                  <Button
                    variant="outline"
                    disabled={host.provisional}
                    size="xs"
                    onClick={() => useShellStore.getState().selectHost(host.hostId)}
                  >
                    {t('remote.hostsOpen')}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={host.provisional}
                    size="xs"
                    leadingIcon="arrows-clockwise"
                    loading={pending === `retry:${host.hostId}`}
                    aria-label={t('remote.hostsRetry')}
                    title={t('remote.hostsRetry')}
                    onClick={() =>
                      void run(`retry:${host.hostId}`, (bridge) => bridge.connectHost(host.hostId))
                    }
                  />
                  <Button
                    variant="ghost"
                    size="xs"
                    leadingIcon="x"
                    loading={pending === `forget:${host.hostId}`}
                    aria-label={t('remote.hostsForget')}
                    title={t('remote.hostsForget')}
                    onClick={() => void forget(host.hostId)}
                  />
                </div>
              </div>
            ))}
          </div>
        )}

        {error ? (
          <div role="alert" className="kpbl-settings-banner" data-tone="danger">
            <span>{t('remote.actionFailed', { message: error })}</span>
            <Button variant="ghost" size="xs" onClick={() => setError('')}>
              {t('settings.dismissError')}
            </Button>
          </div>
        ) : null}

        <div className="kpbl-remote-host-form">
          <TextField
            aria-label={t('remote.hostsPlaceholder')}
            mono
            value={link}
            placeholder="kapibala://pair?host=…"
            onChange={(event) => setLink(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter' && link.trim().length > 0 && !pairingBusy && !pending) {
                event.preventDefault();
                pair();
              }
            }}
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
        </div>

        <p className="kpbl-row-meta-line">{t('remote.hostsSecurityHint')}</p>
      </div>
    </details>
  );
}
