import { formatActivityTimestamp } from '../../../shared/i18n/index.js';
import type { RemoteDeviceSummary } from '../../../shared/remote-contracts.js';
import { useI18n } from '../../i18n.js';
import { Badge, Button, EmptyState, SettingRow, SettingSection } from '../../ui/index.js';

/**
 * `RemoteDevicesSection` 入参契约：
 * - `devices` 是主进程给出的授权快照，页面不做本地过滤或排序，保证与宿主判定一致；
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
 * 已配对设备列表：设备名、指纹前缀、最后活跃时间、能力胶囊与撤销入口。
 * 失败边界：`lastSeenAt` 为 null 表示该设备自配对后从未连接，此时展示「尚未连接过」而不是伪造时间。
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

  return (
    <SettingSection title={t('remote.devicesSection')} description={t('remote.devicesDesc')}>
      {devices.length === 0 ? (
        <EmptyState
          icon="globe"
          title={t('remote.devicesEmpty')}
          description={t('remote.devicesDesc')}
        />
      ) : (
        devices.map((device) => (
          <SettingRow
            key={device.deviceKey}
            align="start"
            title={
              <span className="kpbl-row-title-line">
                <span>{device.deviceName}</span>
                <Badge outline className="kpbl-tabular">
                  {t('remote.deviceWorkspaces', { count: device.workspaces.length })}
                </Badge>
                <Badge tone={device.canSend ? 'info' : 'neutral'}>
                  {device.canSend ? t('remote.deviceCanSend') : t('remote.deviceReadOnly')}
                </Badge>
                <Badge tone={device.canApprove ? 'success' : 'neutral'}>
                  {device.canApprove
                    ? t('remote.deviceCanApprove')
                    : t('remote.deviceCannotApprove')}
                </Badge>
              </span>
            }
            description={
              <span className="kpbl-row-subline">
                <code className="kpbl-mono-inline">{device.deviceKey.slice(0, 16)}</code>
                <span aria-hidden="true">·</span>
                <span>{describeLastSeen(device.lastSeenAt)}</span>
                <span aria-hidden="true">·</span>
                <span>
                  {t('remote.devicePairedAt', {
                    time: formatActivityTimestamp(device.pairedAt, '24h', locale),
                  })}
                </span>
              </span>
            }
            control={
              <Button
                variant="outline"
                size="xs"
                leadingIcon="trash"
                loading={pending === `revoke:${device.deviceKey}`}
                disabled={busy}
                aria-label={t('remote.revokeAria', { name: device.deviceName })}
                onClick={() => onRevoke(device.deviceKey)}
              >
                {t('remote.revoke')}
              </Button>
            }
          />
        ))
      )}
    </SettingSection>
  );
}
