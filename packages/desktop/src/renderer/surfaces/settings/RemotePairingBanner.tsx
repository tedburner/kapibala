import type { RemoteStatus } from '../../../shared/remote-contracts.js';
import { formatShortFingerprint } from '../../../shared/remote-window.js';
import { useI18n } from '../../i18n.js';
import { Badge, Button, Icon } from '../../ui/index.js';

/**
 * `RemotePairingBanner` 入参契约：
 * - `pairing` 来自主进程推送，`pairingId` 就是允许/拒绝的唯一凭据，本组件不缓存任何请求状态；
 * - `remainingSeconds` 为 0 表示请求已过期，此时两个决策按钮都禁用，等待主进程推来新请求；
 * - `pending` 只用于点亮本次操作的加载态，`busy` 表示背景已有其它写操作在途。
 */
export interface RemotePairingBannerProps {
  readonly pairing: NonNullable<RemoteStatus['pairing']>;
  readonly remainingSeconds: number;
  readonly pending?: string;
  readonly busy: boolean;
  readonly onDecide: (pairingId: string, accept: boolean) => void;
}

/**
 * 待确认配对的置顶提醒卡：实时倒计时、设备名与指纹核对，以及允许/拒绝入口。
 * 设计取舍：指纹只展示前 16 位——足够人工逐字核对，又避免整屏 64 位十六进制噪音。
 */
export function RemotePairingBanner({
  pairing,
  remainingSeconds,
  pending,
  busy,
  onDecide,
}: RemotePairingBannerProps) {
  const { t } = useI18n();
  const expired = remainingSeconds <= 0;

  return (
    <section
      aria-live="polite"
      className="kpbl-settings-banner kpbl-settings-banner-stacked"
      data-tone="warning"
    >
      <div className="kpbl-settings-banner-head">
        <div className="min-w-0 flex-1">
          <div className="kpbl-row-title-line">
            <Icon name="warning" size={14} />
            <span className="kpbl-setting-row-title">{t('remote.pairingTitle')}</span>
            <Badge tone={expired ? 'neutral' : 'pulse'} className="kpbl-tabular">
              {expired
                ? t('remote.pairingExpired')
                : t('remote.pairingRemaining', { seconds: remainingSeconds })}
            </Badge>
          </div>
          <p className="kpbl-setting-row-desc">{t('remote.pairingDesc')}</p>
        </div>
        <div className="kpbl-row-title-line">
          <Button
            variant="outline"
            size="sm"
            loading={pending === 'deny'}
            disabled={expired || busy}
            onClick={() => onDecide(pairing.pairingId, false)}
          >
            {t('remote.pairingDeny')}
          </Button>
          <Button
            variant="solid"
            size="sm"
            leadingIcon="check"
            loading={pending === 'approve'}
            disabled={expired || busy}
            onClick={() => onDecide(pairing.pairingId, true)}
          >
            {t('remote.pairingApprove')}
          </Button>
        </div>
      </div>
      <div className="kpbl-row-subline">
        <span>{t('remote.pairingDevice')}</span>
        <span className="kpbl-setting-row-title">{pairing.deviceName}</span>
        <span aria-hidden="true">·</span>
        <span>{t('remote.pairingFingerprint')}</span>
        <code className="kpbl-mono-inline">{formatShortFingerprint(pairing.fingerprint)}</code>
      </div>
    </section>
  );
}
