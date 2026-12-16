import { Button, IconButton, TextField } from '../ui/index.js';
import type { RemoteTranslate } from './RemoteThreadView.js';

export interface RemoteRenameBarProps {
  readonly workspaceId: string;
  readonly conversationId: string;
  readonly title: string;
  readonly t: RemoteTranslate;
  readonly onTitleChange: (title: string) => void;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

/**
 * 远程会话重命名条：回车或点击保存提交，Esc 取消。
 * 前置约束：标题为空（仅空白）时禁止提交；受控值由父组件持有，以便取消时整体丢弃草稿。
 */
export function RemoteRenameBar({
  workspaceId,
  conversationId,
  title,
  t,
  onTitleChange,
  onConfirm,
  onCancel,
}: RemoteRenameBarProps) {
  const submittable = Boolean(title.trim());
  return (
    <div className="kpbl-remote-session-header">
      <TextField
        value={title}
        aria-label={t('rail.rename')}
        onValueChange={onTitleChange}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && submittable) onConfirm();
          else if (event.key === 'Escape') onCancel();
        }}
      />
      <div className="kpbl-remote-header-actions">
        <Button size="xs" variant="solid" disabled={!submittable} onClick={onConfirm}>
          {t('remote.relaySave')}
        </Button>
        <Button size="xs" variant="ghost" onClick={onCancel}>
          {t('general.cancel')}
        </Button>
      </div>
    </div>
  );
}
