import { useI18n } from '../../i18n.js';
import { selectInboxItems, useWorkspaceStore } from '../../stores/index.js';
import { StatusDot } from '../../ui/index.js';

/**
 * 壳内设置独占主舞台期间的后台待审批提醒胶囊：
 * 当任意会话处于 `waiting_approval` 状态时在设置左侧栏显式提示，点击立即返回工作台处理，避免漏批。
 */
export function SettingsPendingApprovalChip({
  onReturnToWorkspace,
}: {
  readonly onReturnToWorkspace: () => void;
}) {
  const { t } = useI18n();
  const spaces = useWorkspaceStore((s) => s.spaces);
  const liveStatuses = useWorkspaceStore((s) => s.liveStatuses);
  const externalByWorkspace = useWorkspaceStore((s) => s.externalByWorkspace);
  const waitingCount = selectInboxItems({ spaces, liveStatuses, externalByWorkspace }).filter(
    (item) => item.status === 'waiting_approval',
  ).length;
  if (waitingCount === 0) return null;

  return (
    <button type="button" className="kpbl-settings-approval-alert" onClick={onReturnToWorkspace}>
      <StatusDot status="waiting_approval" />
      <span className="min-w-0 flex-1 truncate">
        {t('settings.pendingApprovalAlert', { count: waitingCount })}
      </span>
    </button>
  );
}
