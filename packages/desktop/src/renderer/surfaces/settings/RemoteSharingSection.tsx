import { useMemo, useState } from 'react';
import type { Workspace } from '../../../shared/contracts.js';
import type {
  RemoteSharingPatch,
  RemoteSharingSettings,
} from '../../../shared/remote-contracts.js';
import { useI18n } from '../../i18n.js';
import {
  Badge,
  Button,
  MiddleTruncate,
  SettingRow,
  SettingSection,
  Switch,
  TextField,
} from '../../ui/index.js';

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
 * 共享上限区：工作区多选、按工作区 ID 手动授权，以及「可发送 / 可审批」两项能力上限。
 * 设计取舍：未登记在本机的工作区 ID 仍然保留可移除入口——授权快照可能来自另一台设备的写入，
 * 页面不能因为本地工作区列表未加载就把它们静默丢弃。
 */
export function RemoteSharingSection({
  spaces,
  sharing,
  disabled,
  onUpdate,
}: RemoteSharingSectionProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  const granted = sharing?.workspaces ?? [];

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

  function addWorkspaceById(): void {
    const id = draft.trim();
    if (!id) return;
    setDraft('');
    if (granted.includes(id)) return;
    onUpdate({ workspaces: [...granted, id] });
  }

  return (
    <SettingSection title={t('remote.sharingSection')} description={t('remote.sharingDesc')}>
      <SettingRow
        align="start"
        title={t('remote.workspacesTitle')}
        description={t('remote.workspacesDesc')}
        control={
          <Badge tone={granted.length > 0 ? 'info' : 'neutral'} className="kpbl-tabular">
            {granted.length}
          </Badge>
        }
      >
        {spaces.length === 0 && orphanIds.length === 0 ? (
          <p className="kpbl-field-hint">{t('remote.workspaceEmpty')}</p>
        ) : (
          <div className="flex flex-col gap-2">
            {spaces.map((space) => (
              <div key={space.id} className="kpbl-row-title-line">
                <Switch
                  size="sm"
                  checked={granted.includes(space.id)}
                  disabled={disabled}
                  label={space.name}
                  onCheckedChange={(next) => toggleWorkspace(space.id, next)}
                />
                <MiddleTruncate mono maxChars={44} text={space.root} />
              </div>
            ))}
            {orphanIds.map((workspaceId) => (
              <div key={workspaceId} className="kpbl-row-title-line">
                <code className="kpbl-mono-inline">{workspaceId}</code>
                <Badge tone="warning">{t('remote.workspaceUnknown')}</Badge>
                <Button
                  variant="ghost"
                  size="xs"
                  leadingIcon="x"
                  disabled={disabled}
                  aria-label={t('remote.workspaceRemoveAria', { id: workspaceId })}
                  onClick={() => toggleWorkspace(workspaceId, false)}
                >
                  {t('remote.remove')}
                </Button>
              </div>
            ))}
          </div>
        )}
      </SettingRow>

      <SettingRow
        align="start"
        title={t('remote.workspaceAddAria')}
        description={t('remote.workspaceAddPlaceholder')}
        control={
          <span className="kpbl-row-title-line">
            <TextField
              mono
              containerClassName="kpbl-inline-key-field"
              value={draft}
              aria-label={t('remote.workspaceAddAria')}
              placeholder={t('remote.workspaceAddPlaceholder')}
              disabled={disabled}
              onValueChange={setDraft}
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
              disabled={disabled || !draft.trim()}
              onClick={addWorkspaceById}
            >
              {t('remote.workspaceAdd')}
            </Button>
          </span>
        }
      />

      <SettingRow
        title={t('remote.canSend')}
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
        title={t('remote.canApprove')}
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
    </SettingSection>
  );
}
