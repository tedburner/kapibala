import { useI18n } from '../../i18n.js';
import { selectInboxItems, useWorkspaceStore } from '../../stores/index.js';
import { StatusDot } from '../../ui/index.js';

/**
 * 壳内设置独占主舞台期间的后台待审批提醒胶囊：
 * 当任意会话处于 `waiting_approval` 状态时在设置左侧栏显式提示，点击直接跳转到首个待审批会话（缺省回退至返回工作台）。
 */
export function SettingsPendingApprovalChip({
  onReturnToWorkspace,
  onOpenWaitingSession,
}: {
  readonly onReturnToWorkspace: () => void;
  readonly onOpenWaitingSession?: (sessionKey: string, workspaceId: string) => void;
}) {
  const { t } = useI18n();
  const spaces = useWorkspaceStore((s) => s.spaces);
  const liveStatuses = useWorkspaceStore((s) => s.liveStatuses);
  const externalByWorkspace = useWorkspaceStore((s) => s.externalByWorkspace);
  const waitingItems = selectInboxItems({ spaces, liveStatuses, externalByWorkspace }).filter(
    (item) => item.status === 'waiting_approval',
  );
  const firstWaiting = waitingItems[0];
  if (!firstWaiting) return null;

  return (
    <button
      type="button"
      className="kpbl-settings-approval-alert"
      onClick={() => {
        onReturnToWorkspace();
        onOpenWaitingSession?.(firstWaiting.sessionKey, firstWaiting.workspaceId);
      }}
    >
      <StatusDot status="waiting_approval" />
      <span className="min-w-0 flex-1 truncate">
        {t('settings.pendingApprovalAlert', { count: waitingItems.length })}
      </span>
    </button>
  );
}
