import { QRCodeSVG } from 'qrcode.react';
import { useCallback, useEffect, useState } from 'react';
import type { DesktopAPI, Workspace } from '../../../shared/contracts.js';
import type { RemoteSharingPatch, RemoteStatus } from '../../../shared/remote-contracts.js';
import { useI18n } from '../../i18n.js';
import { useWorkspaceStore } from '../../stores/index.js';
import {
  Badge,
  Button,
  SettingRow,
  SettingSection,
  StatusDot,
  Switch,
  TextField,
} from '../../ui/index.js';
import { RemoteDevicesSection } from './RemoteDevicesSection.js';
import { RemoteHostsSection } from './RemoteHostsSection.js';
import { RemotePairingBanner } from './RemotePairingBanner.js';
import { RemoteSharingSection } from './RemoteSharingSection.js';
import { copyTextSafe, withSettingsWatchdog } from './settings-helpers.js';

/** 远程访问桥接面：`DesktopAPI.remote`，页面只消费命名方法，不接触 IPC 通道或监听地址。 */
type RemoteBridge = DesktopAPI['remote'];

/**
 * 取出 preload 注入的远程访问桥接面。
 * 前置约束：仅在渲染进程内可用；服务端渲染与未注入桥接的旧版壳层一律返回 `undefined`，
 * 由调用方降级为只读提示，而不是在渲染期抛错。
 */
function resolveRemoteBridge(): RemoteBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window.kapibala as DesktopAPI | undefined)?.remote;
}

/**
 * 把 IPC 拒绝原因收敛为一行可读文案。
 * 失败边界：非 `Error` 抛出值（字符串、对象）没有可靠消息字段，统一回退到调用方给出的兜底文案，
 * 避免把 `[object Object]` 直接渲染给用户。
 */
function describeError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** 计算邀请码与配对请求的剩余有效秒数；已过期或时间戳非法时恒为 0。 */
function remainingSeconds(expiresAt: number | undefined, now: number): number {
  if (!expiresAt || !Number.isFinite(expiresAt)) return 0;
  return Math.max(0, Math.ceil((expiresAt - now) / 1_000));
}

/**
 * `RemoteAccessPage` 入参契约（017 §6.7 远程访问设置面）：
 * - 数据真源完全来自主进程 `remote.status()` 与 `onStatus` 推送，页面不缓存授权结论；
 * - `spaces` 只用于把工作区 ID 渲染成人类可读名称，缺省时回退到工作区 Store；
 * - 所有写操作都串行化：任一请求在途时其余控件禁用，避免并发补丁互相覆盖。
 */
export interface RemoteAccessPageProps {
  readonly active?: boolean;
  readonly spaces?: readonly Workspace[];
}

/**
 * 壳内设置中心「远程访问」页面：共享开关、本机信息、邀请码、待确认配对、共享上限与已配对设备。
 */
export function RemoteAccessPage({ active = true, spaces: propSpaces }: RemoteAccessPageProps) {
  const { t } = useI18n();
  const storeSpaces = useWorkspaceStore((s) => s.spaces);
  const spaces: readonly Workspace[] = propSpaces ?? storeSpaces;
  const [status, setStatus] = useState<RemoteStatus>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<string>();
  const [copied, setCopied] = useState<string>();
  const [endpoint, setEndpoint] = useState<string>();
  const [now, setNow] = useState(() => Date.now());

  const refresh = useCallback(async (): Promise<void> => {
    const bridge = resolveRemoteBridge();
    if (!bridge) {
      setLoading(false);
      setError(t('remote.bridgeMissing'));
      return;
    }
    setLoading(true);
    try {
      setStatus(await withSettingsWatchdog(bridge.status(), t('remote.timeout')));
      setError('');
    } catch (err) {
      setError(t('remote.loadFailed', { message: describeError(err, t('remote.unknownError')) }));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!active) return;
    const bridge = resolveRemoteBridge();
    if (!bridge) {
      setLoading(false);
      setError(t('remote.bridgeMissing'));
      return;
    }
    void refresh();
    // 主进程推送是配对请求实时弹出的唯一来源：订阅失效即等同于漏掉一次授权确认。
    return bridge.onStatus((next) => {
      setStatus(next);
    });
  }, [active, refresh, t]);

  const invitationDeadline = status?.invitation?.expiresAt ?? 0;
  const pairingDeadline = status?.pairing?.expiresAt ?? 0;

  // 倒计时只在存在有效期限时启动，到期后自行停摆，避免空闲页面每秒重渲染。
  useEffect(() => {
    if (!active) return;
    const deadline = Math.max(invitationDeadline, pairingDeadline);
    if (deadline <= Date.now()) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= deadline) clearInterval(timer);
    }, 1_000);
    return () => clearInterval(timer);
  }, [active, invitationDeadline, pairingDeadline]);

  const enabled = status?.enabled ?? false;
  const sharing = status?.sharing;
  const addresses = status?.addresses ?? [];
  const devices = status?.devices ?? [];
  const invitation = status?.invitation;
  const pairing = status?.pairing;
  const busy = Boolean(pending);
  const sharingDisabled = !status || busy;
  const savedEndpoint = sharing?.tailnetUrl ?? '';
  const tailnetUrl = endpoint ?? savedEndpoint;

  const inviteRemaining = remainingSeconds(invitation?.expiresAt, now);
  const pairingRemaining = remainingSeconds(pairing?.expiresAt, now);

  /**
   * 串行执行一次桥接写操作：成功后用主进程返回的整份快照替换本地状态，
   * 失败时保留上一次快照并在页内展示原因，绝不用乐观更新伪造已生效的授权。
   */
  async function runAction(
    key: string,
    task: (bridge: RemoteBridge) => Promise<RemoteStatus>,
  ): Promise<void> {
    const bridge = resolveRemoteBridge();
    if (!bridge || pending) return;
    setPending(key);
    setError('');
    try {
      setStatus(await withSettingsWatchdog(task(bridge), t('remote.timeout')));
      if (key === 'endpoint') setEndpoint(undefined);
    } catch (err) {
      const message = describeError(err, t('remote.unknownError'));
      setError(
        message.includes('REMOTE_LAN_UNAVAILABLE')
          ? t('remote.lanUnavailable')
          : t('remote.actionFailed', { message }),
      );
    } finally {
      setPending(undefined);
    }
  }

  function toggleSharing(next: boolean): void {
    void runAction(next ? 'enable' : 'disable', (bridge) =>
      next ? bridge.enable() : bridge.disable(),
    );
  }

  function decidePairing(pairingId: string, accept: boolean): void {
    void runAction(accept ? 'approve' : 'deny', (bridge) =>
      accept ? bridge.approvePairing(pairingId) : bridge.denyPairing(pairingId),
    );
  }

  function applySharing(patch: RemoteSharingPatch): void {
    void runAction(patch.tailnetUrl !== undefined ? 'endpoint' : 'sharing', (bridge) =>
      bridge.updateSharing(patch),
    );
  }

  /** 复制并给出 2 秒可见反馈；剪贴板不可用时明确提示手动复制，而不是静默失败。 */
  async function copyValue(field: string, value: string): Promise<void> {
    if (!(await copyTextSafe(value))) {
      setError(t('remote.copyFailed'));
      return;
    }
    setCopied(field);
    setTimeout(() => {
      setCopied((current) => (current === field ? undefined : current));
    }, 2_000);
  }

  return (
    <div className="kpbl-settings-stack">
      {error ? (
        <div role="alert" className="kpbl-settings-banner" data-tone="danger">
          <span>{error}</span>
          <span className="kpbl-row-title-line">
            {!status ? (
              <Button variant="outline" size="xs" onClick={() => void refresh()}>
                {t('remote.retry')}
              </Button>
            ) : null}
            <Button variant="ghost" size="xs" onClick={() => setError('')}>
              {t('settings.dismissError')}
            </Button>
          </span>
        </div>
      ) : null}

      {pairing ? (
        <RemotePairingBanner
          pairing={pairing}
          remainingSeconds={pairingRemaining}
          pending={pending}
          busy={busy}
          onDecide={decidePairing}
        />
      ) : null}

      <SettingSection title={t('remote.shareSection')} description={t('remote.shareDesc')}>
        <SettingRow
          title={
            <span className="kpbl-row-title-line">
              <span>{t('remote.shareToggle')}</span>
              {status ? (
                <StatusDot
                  status={enabled ? 'success' : 'offline'}
                  label={enabled ? t('remote.statusEnabled') : t('remote.statusDisabled')}
                  showLabel
                />
              ) : null}
            </span>
          }
          description={
            status
              ? t('remote.connections', { count: status.connections })
              : loading
                ? t('remote.loading')
                : undefined
          }
          control={
            <Switch
              checked={enabled}
              disabled={!status || busy || (!enabled && tailnetUrl.trim() !== savedEndpoint)}
              aria-label={t('remote.shareToggle')}
              onCheckedChange={toggleSharing}
            />
          }
        />
      </SettingSection>

      <SettingSection title={t('remote.localSection')} description={t('remote.localDesc')}>
        <SettingRow align="start" title={t('remote.tailnet')} description={t('remote.tailnetDesc')}>
          <div className="kpbl-row-title-line">
            <TextField
              aria-label={t('remote.tailnet')}
              placeholder="wss://host.tailnet.ts.net/kapibala"
              value={tailnetUrl}
              disabled={sharingDisabled || enabled}
              onValueChange={setEndpoint}
            />
            <Button
              size="xs"
              disabled={sharingDisabled || enabled || tailnetUrl.trim() === savedEndpoint}
              onClick={() => applySharing({ tailnetUrl: tailnetUrl.trim() })}
            >
              {t('remote.saveEndpoint')}
            </Button>
          </div>
        </SettingRow>
        <SettingRow
          title={t('remote.port')}
          description={t('remote.portDesc')}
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
            ) : (
              t('remote.loading')
            )
          }
          control={
            <Button
              variant="ghost"
              size="xs"
              leadingIcon={copied === 'fingerprint' ? 'check' : 'copy'}
              disabled={!status}
              onClick={() => {
                if (status) void copyValue('fingerprint', status.fingerprint);
              }}
            >
              {copied === 'fingerprint' ? t('remote.copied') : t('remote.copy')}
            </Button>
          }
        />
        <SettingRow
          align="start"
          title={t('remote.addresses')}
          description={
            addresses.length === 0 ? (
              t('remote.notListening')
            ) : (
              <span className="flex flex-col gap-1">
                {addresses.map((address) => (
                  <code key={address} className="kpbl-mono-inline">
                    {address}
                  </code>
                ))}
              </span>
            )
          }
        />
      </SettingSection>

      <SettingSection
        title={t('remote.inviteSection')}
        description={t('remote.inviteDesc')}
        actions={
          <Button
            variant="solid"
            size="sm"
            leadingIcon="plus"
            loading={pending === 'invite'}
            disabled={!enabled || busy}
            onClick={() => void runAction('invite', (bridge) => bridge.invite())}
          >
            {invitation ? t('remote.inviteRegenerate') : t('remote.inviteGenerate')}
          </Button>
        }
      >
        {invitation ? (
          <>
            {inviteRemaining > 0 ? (
              <SettingRow
                title={t('remote.scan')}
                control={
                  <QRCodeSVG
                    value={invitation.uri}
                    marginSize={4}
                    size={224}
                    level="M"
                    aria-label={t('remote.scan')}
                    role="img"
                  />
                }
              />
            ) : null}
            <SettingRow
              title={t('remote.inviteCode')}
              description={
                inviteRemaining > 0
                  ? t('remote.inviteRemaining', { seconds: inviteRemaining })
                  : t('remote.inviteExpired')
              }
              control={
                <span className="kpbl-row-title-line">
                  <code className="kpbl-dialog-mono-box">{invitation.code}</code>
                  <Button
                    variant="ghost"
                    size="xs"
                    leadingIcon={copied === 'code' ? 'check' : 'copy'}
                    onClick={() => void copyValue('code', invitation.code)}
                  >
                    {copied === 'code' ? t('remote.copied') : t('remote.copy')}
                  </Button>
                </span>
              }
            />
            <SettingRow
              align="start"
              title={t('remote.inviteUri')}
              description={<code className="kpbl-mono-inline">{invitation.uri}</code>}
              control={
                <Button
                  variant="ghost"
                  size="xs"
                  leadingIcon={copied === 'uri' ? 'check' : 'copy'}
                  onClick={() => void copyValue('uri', invitation.uri)}
                >
                  {copied === 'uri' ? t('remote.copied') : t('remote.copy')}
                </Button>
              }
            />
          </>
        ) : (
          <SettingRow
            title={t('remote.inviteGenerate')}
            description={enabled ? t('remote.inviteDesc') : t('remote.inviteRequiresSharing')}
          />
        )}
      </SettingSection>

      <RemoteSharingSection
        spaces={spaces}
        sharing={sharing}
        disabled={sharingDisabled}
        onUpdate={applySharing}
      />

      <RemoteHostsSection active={active} />

      <RemoteDevicesSection
        devices={devices}
        pending={pending}
        busy={busy}
        onRevoke={(deviceKey) => {
          void runAction(`revoke:${deviceKey}`, (bridge) => bridge.revoke(deviceKey));
        }}
      />
    </div>
  );
}
