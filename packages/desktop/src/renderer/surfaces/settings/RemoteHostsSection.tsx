import { useCallback, useEffect, useState } from 'react';
import type { DesktopAPI } from '../../../shared/contracts.js';
import type { TranslationKey } from '../../../shared/i18n/index.js';
import type { RemoteHostList, RemoteHostSummary } from '../../../shared/remote-window.js';
import { useI18n } from '../../i18n.js';
import { Badge, Button, SettingRow, SettingSection, StatusDot, TextField } from '../../ui/index.js';
import { withSettingsWatchdog } from './settings-helpers.js';

type RemoteBridge = DesktopAPI['remote'];

/**
 * 取出 preload 注入的远程桥接面。
 * 前置约束：旧版壳层可能没有远程桥接；这种情况返回 `undefined`，页面降级为只读提示。
 */
function resolveBridge(): RemoteBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window.kapibala as DesktopAPI | undefined)?.remote;
}

/** 阶段文案：与连接阶段一一对应，未知阶段按未连接处理。 */
function phaseLabelKey(host: RemoteHostSummary): TranslationKey {
  if (host.phase === 'connected') return 'remote.hostsConnected';
  if (host.phase === 'connecting') return 'remote.hostsConnecting';
  if (host.phase === 'pairing') return 'remote.hostsPairing';
  if (host.phase === 'failed') return 'remote.hostsFailed';
  return 'remote.hostsIdle';
}

/** 阶段圆点：只有已连接是成功态，失败是危险态，等待确认是警告态。 */
function phaseStatus(host: RemoteHostSummary): 'success' | 'danger' | 'warning' | 'offline' {
  if (host.phase === 'connected') return 'success';
  if (host.phase === 'failed') return 'danger';
  if (host.phase === 'pairing') return 'warning';
  return 'offline';
}

/**
 * 把 IPC 失败翻成页面文案。
 * 前置约束：Electron 会在拒绝信息里包裹一层「Error invoking remote method …」，
 *   因此按固定码做子串匹配，而不是比较整段消息。
 */
function translatePairingError(
  message: string,
  t: (key: TranslationKey, params?: Readonly<Record<string, string | number>>) => string,
): string {
  if (message.includes('PAIRING_LINK_UNSUPPORTED_HOST')) return t('remote.hostsLinkUnsupported');
  if (message.includes('PAIRING_LINK_INVALID')) return t('remote.hostsLinkInvalid');
  if (message.includes('REMOTE_HOST_LIMIT')) return t('remote.hostsLimit');
  return message;
}

/**
 * 设置中心「连接其他电脑」：粘贴邀请、查看配对记录、打开远程窗口。
 * 前置约束：配对握手可能是异步的（需对方本机确认），因此列表只以主进程推送为准，
 *   不在页面上维护「已配对」的乐观状态。
 * 失败边界：链接解析与握手失败都以页面内错误呈现，配对记录保留，用户可以重试或移除。
 */
export function RemoteHostsSection({ active = true }: { readonly active?: boolean }) {
  const { t } = useI18n();
  const [list, setList] = useState<RemoteHostList>({ hosts: [] });
  const [link, setLink] = useState('');
  const [pairing, setPairing] = useState<{ hostId: string; input: string }>();
  useEffect(() => {
    if (!pairing) return;
    const host = list.hosts.find((item) => item.hostId === pairing.hostId);
    if (host?.phase === 'connected' && !host.provisional)
      setLink((current) => (current === pairing.input ? '' : current));
    if (!host || host.phase === 'connected' || host.phase === 'failed') setPairing(undefined);
  }, [list, pairing]);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<string>();

  const refresh = useCallback(async (): Promise<void> => {
    const bridge = resolveBridge();
    if (!bridge) return;
    try {
      setList(await withSettingsWatchdog(bridge.hosts(), t('remote.timeout')));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('remote.unknownError'));
    }
  }, [t]);

  useEffect(() => {
    if (!active) return;
    const bridge = resolveBridge();
    if (!bridge) return;
    void refresh();
    return bridge.onHosts((next) => setList(next));
  }, [active, refresh]);

  /** 所有写操作串行执行；成功后用主进程返回的整份列表替换本地状态。 */
  async function run(key: string, task: (bridge: RemoteBridge) => Promise<RemoteHostList>) {
    const bridge = resolveBridge();
    if (!bridge || pending) return;
    setPending(key);
    setError('');
    try {
      const result = await withSettingsWatchdog(task(bridge), t('remote.timeout'));
      setList(result);
      const candidate = result.hosts.find((host) => host.provisional);
      if (key === 'pair' && candidate) setPairing({ hostId: candidate.hostId, input: link });
    } catch (err) {
      const message = err instanceof Error ? err.message : t('remote.unknownError');
      setError(translatePairingError(message, t));
    } finally {
      setPending(undefined);
    }
  }

  function pair(): void {
    const value = link.trim();
    if (!value) return;
    void run('pair', (bridge) => bridge.pairHost(value));
  }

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
              disabled={!!pairing || !!pending || link.trim().length === 0}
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
