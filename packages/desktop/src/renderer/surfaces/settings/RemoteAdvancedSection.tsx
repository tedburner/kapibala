import { useState } from 'react';
import type {
  RemoteRelayProbeResult,
  RemoteSharingPatch,
  RemoteStatus,
} from '../../../shared/remote-contracts.js';
import { useI18n } from '../../i18n.js';
import { Badge, Button, Icon, SettingRow, TextField } from '../../ui/index.js';

/**
 * `RemoteAdvancedSection` 入参契约：
 * - 默认折叠，收纳自部署 Relay、Tailscale 端点、监听端口/地址、本机指纹、完整邀请链接与按 ID 添加工作区；
 * - 端点与密钥写操作统一经 `onUpdate` 串行提交，不绕过主进程校验与私有存储。
 */
export interface RemoteAdvancedSectionProps {
  readonly status?: RemoteStatus;
  readonly enabled: boolean;
  readonly loading: boolean;
  readonly sharingDisabled: boolean;
  readonly savedEndpoint: string;
  readonly tailnetUrl: string;
  readonly copied?: string;
  readonly onEndpointChange: (value: string) => void;
  readonly onUpdate: (patch: RemoteSharingPatch) => Promise<boolean>;
  readonly onProbeRelay: (url: string) => Promise<RemoteRelayProbeResult>;
  readonly onCopy: (field: string, value: string) => Promise<void>;
}

/**
 * 远程访问设置页底部「高级」折叠区：
 * 使用原生 `<details>` 渐进披露自部署 Relay、Tailscale 与运维诊断信息，避免主界面堆砌。
 */
export function RemoteAdvancedSection({
  status,
  enabled,
  loading,
  sharingDisabled,
  savedEndpoint,
  tailnetUrl,
  copied,
  onEndpointChange,
  onUpdate,
  onProbeRelay,
  onCopy,
}: RemoteAdvancedSectionProps) {
  const { t } = useI18n();
  const [workspaceDraft, setWorkspaceDraft] = useState('');
  const [relayUrlDraft, setRelayUrlDraft] = useState<string>();
  const [relayTokenDraft, setRelayTokenDraft] = useState('');
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<RemoteRelayProbeResult>();

  const sharing = status?.sharing;
  const addresses = status?.addresses ?? [];
  const invitation = status?.invitation;
  const grantedWorkspaces = sharing?.workspaces ?? [];
  const savedRelayUrl = sharing?.relayUrl ?? '';
  const relayUrlValue = relayUrlDraft ?? savedRelayUrl;
  const relayState = status?.relayState ?? 'disabled';

  const hostRelayChanged =
    relayUrlValue.trim() !== savedRelayUrl || relayTokenDraft.trim().length > 0;
  const canSaveRelay = !sharingDisabled && hostRelayChanged && !enabled;

  async function saveRelay(): Promise<void> {
    const patch: RemoteSharingPatch = {};
    if (!enabled && relayUrlValue.trim() !== savedRelayUrl) {
      patch.relayUrl = relayUrlValue.trim();
    }
    if (!enabled && relayTokenDraft.trim()) {
      patch.relayToken = relayTokenDraft.trim();
    }
    if (Object.keys(patch).length === 0) return;
    if (!(await onUpdate(patch))) return;
    setRelayUrlDraft(undefined);
    setRelayTokenDraft('');
  }

  async function runProbe(): Promise<void> {
    const target = relayUrlValue.trim();
    if (!target || probing) return;
    setProbing(true);
    setProbeResult(undefined);
    try {
      setProbeResult(await onProbeRelay(target));
    } finally {
      setProbing(false);
    }
  }

  function addWorkspaceById(): void {
    const id = workspaceDraft.trim();
    if (!id) return;
    setWorkspaceDraft('');
    if (grantedWorkspaces.includes(id)) return;
    onUpdate({ workspaces: [...grantedWorkspaces, id] });
  }

  const relayBadge =
    relayState === 'connected'
      ? { tone: 'success' as const, label: t('remote.relayStateConnected') }
      : relayState === 'connecting'
        ? { tone: 'info' as const, label: t('remote.relayStateConnecting') }
        : relayState === 'error'
          ? { tone: 'danger' as const, label: t('remote.relayStateError') }
          : savedRelayUrl && sharing?.hasRelayToken
            ? { tone: 'info' as const, label: t('remote.relayStateConfigured') }
            : { tone: 'neutral' as const, label: t('remote.statusDisabled') };

  return (
    <details className="kpbl-remote-disclosure">
      <summary className="kpbl-remote-disclosure-summary">
        <span className="kpbl-remote-disclosure-caret" aria-hidden="true">
          <Icon name="caret-right" size={13} />
        </span>
        <span>{t('remote.advancedSection')}</span>
      </summary>

      <div className="kpbl-remote-card">
        <SettingRow
          align="start"
          title={t('remote.relayTitle')}
          description={t('remote.relayDesc')}
          control={<Badge tone={relayBadge.tone}>{relayBadge.label}</Badge>}
        >
          <div className="kpbl-remote-relay-form">
            <div className="kpbl-remote-field-group">
              <span className="kpbl-remote-field-label">{t('remote.relayUrlLabel')}</span>
              <TextField
                aria-label={t('remote.relayUrlLabel')}
                mono
                placeholder={t('remote.relayUrlPlaceholder')}
                value={relayUrlValue}
                disabled={sharingDisabled || enabled}
                onValueChange={(value) => {
                  setRelayUrlDraft(value);
                  setProbeResult(undefined);
                }}
              />
            </div>

            <div className="kpbl-remote-field-group">
              <span className="kpbl-remote-field-label">{t('remote.relayTokenLabel')}</span>
              <TextField
                aria-label={t('remote.relayTokenLabel')}
                type="password"
                mono
                placeholder={
                  sharing?.hasRelayToken
                    ? t('remote.relaySecretSavedPlaceholder')
                    : t('remote.relaySecretPlaceholder')
                }
                value={relayTokenDraft}
                disabled={sharingDisabled || enabled}
                onValueChange={setRelayTokenDraft}
              />
            </div>

            {sharing?.relayRouteId ? (
              <div className="kpbl-remote-copy-field">
                <span className="kpbl-remote-field-label">
                  {t('remote.relayRouteLabel')}:{' '}
                  <code className="kpbl-mono-inline">{sharing.relayRouteId}</code>
                </span>
                <Button
                  variant="ghost"
                  size="xs"
                  leadingIcon="arrows-clockwise"
                  disabled={sharingDisabled || enabled}
                  onClick={() => onUpdate({ resetRelayRoute: true })}
                >
                  {t('remote.relayResetRoute')}
                </Button>
              </div>
            ) : null}

            <div className="kpbl-row-title-line">
              <Button variant="solid" size="sm" disabled={!canSaveRelay} onClick={saveRelay}>
                {t('remote.relaySave')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                loading={probing}
                disabled={probing || !relayUrlValue.trim()}
                onClick={() => void runProbe()}
              >
                {t('remote.relayProbe')}
              </Button>
              {probeResult ? (
                <span className="kpbl-remote-device-meta">
                  {probeResult.ok
                    ? t('remote.relayProbeOk', { version: probeResult.version ?? 1 })
                    : t('remote.relayProbeFailed', {
                        error: probeResult.error ?? 'RELAY_UNREACHABLE',
                      })}
                </span>
              ) : status?.relayError ? (
                <span className="kpbl-remote-device-meta">
                  {t('remote.hostsReason', { reason: status.relayError })}
                </span>
              ) : null}
            </div>
          </div>
        </SettingRow>

        {savedEndpoint && (
          <SettingRow title={t('remote.lanAlongside')}>
            <input
              type="checkbox"
              aria-label={t('remote.lanAlongside')}
              disabled={sharingDisabled || enabled}
              checked={sharing?.allowLanAlongsideTailnet === true}
              onChange={(event) =>
                void onUpdate({ allowLanAlongsideTailnet: event.currentTarget.checked })
              }
            />
          </SettingRow>
        )}
        <SettingRow align="start" title={t('remote.tailnet')} description={t('remote.tailnetDesc')}>
          <div className="kpbl-remote-copy-field">
            <TextField
              aria-label={t('remote.tailnet')}
              mono
              placeholder="wss://host.tailnet.ts.net/kapibala"
              value={tailnetUrl}
              disabled={sharingDisabled || enabled}
              onValueChange={onEndpointChange}
            />
            <Button
              variant="outline"
              size="sm"
              disabled={sharingDisabled || enabled || tailnetUrl.trim() === savedEndpoint}
              onClick={() => onUpdate({ tailnetUrl: tailnetUrl.trim() })}
            >
              {t('remote.saveEndpoint')}
            </Button>
          </div>
        </SettingRow>

        <SettingRow
          title={t('remote.port')}
          description={
            addresses.length > 0 ? (
              <span className="flex flex-col gap-1">
                {addresses.map((address) => (
                  <code key={address} className="kpbl-mono-inline">
                    {address}
                  </code>
                ))}
              </span>
            ) : (
              t('remote.portDesc')
            )
          }
          control={
            <Badge className="kpbl-tabular">
              {status && enabled ? String(status.port) : t('remote.notListening')}
            </Badge>
          }
        />

        <SettingRow
          align="start"
          title={t('remote.fingerprint')}
          description={
            status ? (
              <code className="kpbl-mono-inline">{status.fingerprint}</code>
            ) : loading ? (
              t('remote.loading')
            ) : (
              t('remote.notListening')
            )
          }
          control={
            <Button
              variant="ghost"
              size="xs"
              leadingIcon={copied === 'fingerprint' ? 'check' : 'copy'}
              disabled={!status}
              onClick={() => {
                if (status) void onCopy('fingerprint', status.fingerprint);
              }}
            >
              {copied === 'fingerprint' ? t('remote.copied') : t('remote.copy')}
            </Button>
          }
        />

        {invitation ? (
          <SettingRow
            align="start"
            title={t('remote.inviteUri')}
            description={<code className="kpbl-mono-inline">{invitation.uri}</code>}
            control={
              <Button
                variant="ghost"
                size="xs"
                leadingIcon={copied === 'uri' ? 'check' : 'copy'}
                onClick={() => void onCopy('uri', invitation.uri)}
              >
                {copied === 'uri' ? t('remote.copied') : t('remote.copy')}
              </Button>
            }
          />
        ) : null}

        <SettingRow
          align="start"
          title={t('remote.workspaceAddAria')}
          description={t('remote.workspaceAddPlaceholder')}
        >
          <div className="kpbl-remote-copy-field">
            <TextField
              mono
              value={workspaceDraft}
              aria-label={t('remote.workspaceAddAria')}
              placeholder={t('remote.workspaceAddPlaceholder')}
              disabled={sharingDisabled || sharing?.allWorkspaces}
              onValueChange={setWorkspaceDraft}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  addWorkspaceById();
                }
              }}
            />
            <Button
              variant="outline"
              size="sm"
              leadingIcon="plus"
              disabled={sharingDisabled || sharing?.allWorkspaces || !workspaceDraft.trim()}
              onClick={addWorkspaceById}
            >
              {t('remote.workspaceAdd')}
            </Button>
          </div>
        </SettingRow>
      </div>
    </details>
  );
}
