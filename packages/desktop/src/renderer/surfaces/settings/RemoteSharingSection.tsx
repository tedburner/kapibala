import { useMemo } from 'react';
import type { Workspace } from '../../../shared/contracts.js';
import type {
  RemoteSharingPatch,
  RemoteSharingSettings,
} from '../../../shared/remote-contracts.js';
import { useI18n } from '../../i18n.js';
import { Badge, Button, Icon, MiddleTruncate, SettingRow, Switch } from '../../ui/index.js';

/**
 * `RemoteSharingSection` 入参契约：
 * - `sharing` 是主进程快照，组件不复制授权列表，勾选状态每次都由快照重算；
 * - `disabled` 为真时全部控件禁用（无快照，或已有写操作在途），保证补丁串行提交；
 * - `onUpdate` 只提交增量补丁，页面负责调用 `updateSharing` 并用返回快照覆盖本地状态。
 */
export interface RemoteSharingSectionProps {
  readonly spaces: readonly Workspace[];
  readonly sharing?: RemoteSharingSettings;
  readonly disabled: boolean;
  readonly onUpdate: (patch: RemoteSharingPatch) => void;
}

/**
 * 共享权限与工作区范围卡片：
 * 收敛「允许发起对话 / 允许处理审批」两项能力上限与本机工作区勾选；
 * 设计取舍：按 ID 手动添加工作区属于低频运维操作，已收拢到页面底部「高级」折叠区，
 * 但已存在且未登记在本机的孤立工作区 ID 仍在此处就地呈现可移除入口，避免静默丢失。
 */
export function RemoteSharingSection({
  spaces,
  sharing,
  disabled,
  onUpdate,
}: RemoteSharingSectionProps) {
  const { t } = useI18n();
  const granted = sharing?.workspaces ?? [];
  const all = sharing?.allWorkspaces === true;

  const registeredIds = useMemo(() => new Set(spaces.map((space) => space.id)), [spaces]);
  const orphanIds = useMemo(
    () => granted.filter((id) => !registeredIds.has(id)),
    [granted, registeredIds],
  );

  function toggleWorkspace(workspaceId: string, allowed: boolean): void {
    const next = allowed
      ? granted.includes(workspaceId)
        ? granted
        : [...granted, workspaceId]
      : granted.filter((id) => id !== workspaceId);
    onUpdate({ workspaces: next });
  }

  return (
    <section aria-label={t('remote.sharingSection')} className="kpbl-remote-card">
      <SettingRow
        title={
          <span className="kpbl-row-title-line">
            <Icon name="shield-check" size={15} />
            <span>{t('remote.canSend')}</span>
          </span>
        }
        description={t('remote.canSendDesc')}
        control={
          <Switch
            checked={sharing?.canSend ?? false}
            disabled={disabled}
            aria-label={t('remote.canSend')}
            onCheckedChange={(next) => onUpdate({ canSend: next })}
          />
        }
      />

      <SettingRow
        title={
          <span className="kpbl-row-title-line">
            <Icon name="list-checks" size={15} />
            <span>{t('remote.canApprove')}</span>
          </span>
        }
        description={t('remote.canApproveDesc')}
        control={
          <Switch
            checked={sharing?.canApprove ?? false}
            disabled={disabled}
            aria-label={t('remote.canApprove')}
            onCheckedChange={(next) => onUpdate({ canApprove: next })}
          />
        }
      />

      <SettingRow
        title={t('remote.allWorkspaces')}
        description={t('remote.allWorkspacesDesc')}
        control={
          <Switch
            checked={all}
            disabled={disabled}
            aria-label={t('remote.allWorkspaces')}
            onCheckedChange={(allWorkspaces) => onUpdate({ allWorkspaces })}
          />
        }
      />

      <SettingRow
        align="start"
        title={
          <span className="kpbl-row-title-line">
            <Icon name="folder" size={15} />
            <span>{t('remote.workspacesTitle')}</span>
          </span>
        }
        description={all ? t('remote.allWorkspacesActive') : t('remote.workspacesDesc')}
        control={
          <Badge tone={all || granted.length > 0 ? 'info' : 'neutral'} className="kpbl-tabular">
            {all ? t('remote.allTrusted') : granted.length}
          </Badge>
        }
      >
        {all ? null : spaces.length === 0 && orphanIds.length === 0 ? (
          <p className="kpbl-field-hint">{t('remote.workspaceEmpty')}</p>
        ) : (
          <div className="kpbl-remote-workspace-list">
            {spaces.map((space) => (
              <div key={space.id} className="kpbl-remote-workspace-item">
                <div className="kpbl-remote-workspace-copy">
                  <span className="kpbl-setting-row-title">{space.name}</span>
                  <span className="kpbl-remote-device-meta">
                    <MiddleTruncate mono maxChars={48} text={space.root} />
                  </span>
                </div>
                <Switch
                  size="sm"
                  checked={granted.includes(space.id)}
                  disabled={disabled || (!space.trusted && !granted.includes(space.id))}
                  aria-label={t('remote.workspaceToggleAria', { name: space.name })}
                  onCheckedChange={(next) => toggleWorkspace(space.id, next)}
                />
              </div>
            ))}
            {orphanIds.map((workspaceId) => (
              <div key={workspaceId} className="kpbl-remote-workspace-item">
                <span className="kpbl-row-title-line">
                  <code className="kpbl-mono-inline">{workspaceId}</code>
                  <Badge tone="warning">{t('remote.workspaceUnknown')}</Badge>
                </span>
                <Button
                  variant="ghost"
                  size="xs"
                  leadingIcon="x"
                  disabled={disabled}
                  aria-label={t('remote.workspaceRemoveAria', { id: workspaceId })}
                  onClick={() => toggleWorkspace(workspaceId, false)}
                />
              </div>
            ))}
          </div>
        )}
      </SettingRow>
    </section>
  );
}
