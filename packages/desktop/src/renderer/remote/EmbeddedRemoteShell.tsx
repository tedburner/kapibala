import { useI18n } from '../i18n.js';
import { useShellStore } from '../stores/index.js';
import { HostMenu } from '../surfaces/shell/HostMenu.js';
import { IconButton } from '../ui/index.js';
import { RemoteWindowApp } from './RemoteWindowApp.js';

/** 主窗口内嵌远端主机视图：复用 RemoteWindowApp 并挂载主机切换胶囊与设置入口。 */
export function EmbeddedRemoteShell({
  hostId,
  platform,
}: {
  readonly hostId: string;
  readonly platform: 'darwin' | 'win32' | 'linux';
}) {
  const { t } = useI18n();
  return (
    <RemoteWindowApp
      key={hostId}
      hostId={hostId}
      platform={platform}
      onBackToLocal={() => useShellStore.getState().selectHost(null)}
      hostSwitcher={(hostName) => <HostMenu variant="pill" label={hostName} />}
      railFooter={
        <IconButton
          size="sm"
          icon="gear"
          aria-label={t('rail.openSettingsAria')}
          title=""
          data-tooltip={t('rail.settingsLabel')}
          data-tip-side="top"
          className="kpbl-tip"
          onClick={() => useShellStore.getState().openSettings('remote')}
        />
      }
    />
  );
}
