import { formatActivityTimestamp } from '../../../shared/i18n/index.js';
import type { RemoteDeviceSummary } from '../../../shared/remote-contracts.js';
import { useI18n } from '../../i18n.js';
import { Button, Icon } from '../../ui/index.js';

/**
 * `RemoteDevicesSection` 入参契约：
 * - `devices` 是主进程给出的授权快照，组件不做本地过滤或排序，保证与宿主判定一致；
 * - `pending` 仅在值等于 `revoke:<deviceKey>` 时点亮对应行的撤销加载态，避免全局忙碌误伤可读性；
 * - `onRevoke` 由父级串行执行，本组件只负责呈现与触发，不持有撤销结果。
 */
export interface RemoteDevicesSectionProps {
  readonly devices: readonly RemoteDeviceSummary[];
  readonly pending?: string;
  readonly busy: boolean;
  readonly onRevoke: (deviceKey: string) => void;
}

/**
 * 嵌入主配对卡片底部的已配对设备紧凑列表：
 * 展示设备名、紧凑能力摘要、最后活跃时间与单图标撤销入口，避免独立空态卡片占据过多纵向空间。
 * 失败边界：`lastSeenAt` 为 null 表示该设备自配对后从未连接，此时展示「尚未连接过」而非伪造时间。
 */
export function RemoteDevicesSection({
  devices,
  pending,
  busy,
  onRevoke,
}: RemoteDevicesSectionProps) {
  const { locale, t } = useI18n();

  function describeLastSeen(timestamp: number | null): string {
    return timestamp
      ? t('remote.deviceLastSeen', {
          time: formatActivityTimestamp(timestamp, '24h', locale),
        })
      : t('remote.deviceNeverSeen');
  }

  if (devices.length === 0) {
    return (
      <div className="kpbl-remote-divider-section kpbl-remote-quiet-empty">
        {t('remote.devicesEmpty')}
      </div>
    );
  }

  return (
    <div
      className="kpbl-remote-divider-section kpbl-remote-device-list"
      aria-label={t('remote.devicesSection')}
    >
      {devices.map((device) => (
        <div key={device.deviceKey} className="kpbl-remote-device-row">
          <div className="kpbl-remote-device-main">
            <Icon name="desktop" size={15} />
            <div className="kpbl-remote-device-info">
              <span className="kpbl-setting-row-title">{device.deviceName}</span>
              <span className="kpbl-remote-device-meta">
                <span>
                  {device.allWorkspaces
                    ? t('remote.allTrusted')
                    : t('remote.deviceWorkspaces', { count: device.workspaces.length })}
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {device.canSend ? t('remote.deviceCanSend') : t('remote.deviceReadOnly')}
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {device.canApprove
                    ? t('remote.deviceCanApprove')
                    : t('remote.deviceCannotApprove')}
                </span>
                <span aria-hidden="true">·</span>
                <code className="kpbl-mono-inline">{device.deviceKey.slice(0, 12)}</code>
              </span>
            </div>
          </div>

          <div className="kpbl-remote-device-actions">
            <span className="kpbl-remote-device-meta">{describeLastSeen(device.lastSeenAt)}</span>
            <Button
              variant="ghost"
              size="xs"
              leadingIcon="trash"
              loading={pending === `revoke:${device.deviceKey}`}
              disabled={busy}
              aria-label={t('remote.revokeAria', { name: device.deviceName })}
              title={t('remote.revoke')}
              onClick={() => onRevoke(device.deviceKey)}
            />
          </div>
        </div>
      ))}
    </div>
  );
}
