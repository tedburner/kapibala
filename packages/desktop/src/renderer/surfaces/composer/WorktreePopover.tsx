import { useId, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { AnchoredPopover, Button, Icon, Switch, TextField } from '../../ui/index.js';

/** `WorktreePopover` 入参契约：把工作树开关与可选分支名收进底栏分支触发器的弹出面板。 */
export interface WorktreePopoverProps {
  readonly enabled: boolean;
  readonly branch: string;
  readonly disabled?: boolean;
  readonly onToggle: () => void;
  readonly onBranchChange: (branch: string) => void;
}

/**
 * 新建会话底栏的分支与工作树设置弹出层：
 * 位置紧邻工作区选择器（对齐 Antigravity 布局），弹出层内部采用「更多设置 + 新建工作树开关 + 分支」
 * 的紧凑结构，避免把开关与分支输入框直接平铺在输入工具栏上。
 */
export function WorktreePopover({
  enabled,
  branch,
  disabled = false,
  onToggle,
  onBranchChange,
}: WorktreePopoverProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const switchId = useId();
  const trimmedBranch = branch.trim();
  const triggerLabel = enabled
    ? trimmedBranch || t('composer.worktreeToggle')
    : t('composer.worktreeCurrentBranch');

  return (
    <AnchoredPopover
      open={open && !disabled}
      onOpenChange={(next) => {
        if (!disabled) setOpen(next);
      }}
      placement="top-start"
      className="kpbl-wt-popover"
      trigger={
        <Button
          size="sm"
          variant="ghost"
          leadingIcon="git-branch"
          trailingIcon="caret-down"
          className="kpbl-wt-trigger"
          data-active={enabled ? 'true' : undefined}
          disabled={disabled}
          aria-label={t('composer.worktreeMenuAria', { label: triggerLabel })}
          aria-haspopup="dialog"
          aria-expanded={open && !disabled}
          onClick={() => {
            if (!disabled) setOpen((prev) => !prev);
          }}
        >
          <span className="max-w-36 truncate">{triggerLabel}</span>
        </Button>
      }
    >
      <section className="kpbl-wt-popover-body" aria-labelledby={titleId}>
        <div id={titleId} className="kpbl-wt-popover-head">
          {t('composer.worktreeMoreSettings')}
        </div>
        <div className="kpbl-wt-popover-row">
          <label htmlFor={switchId} className="kpbl-wt-popover-label">
            <Icon name="shuffle" size={14} />
            <span>{t('composer.worktreeToggle')}</span>
          </label>
          <Switch
            id={switchId}
            size="sm"
            checked={enabled}
            disabled={disabled}
            aria-label={t('composer.worktreeToggle')}
            onCheckedChange={(next) => {
              if (next !== enabled) onToggle();
            }}
          />
        </div>
        <div className="kpbl-wt-popover-branch">
          <div className="kpbl-wt-popover-row">
            <span className="kpbl-wt-popover-label">
              <Icon name="git-branch" size={14} />
              <span>{t('composer.worktreeBranchLabel')}</span>
            </span>
            <span className="kpbl-wt-popover-value">
              {enabled
                ? trimmedBranch || t('composer.worktreeAutoBranch')
                : t('composer.worktreeCurrentBranch')}
            </span>
          </div>
          {enabled ? (
            <TextField
              mono
              className="kpbl-wt-branch-input"
              aria-label={t('composer.worktreeBranchAria')}
              placeholder={t('composer.worktreeBranchPlaceholder')}
              value={branch}
              onValueChange={onBranchChange}
            />
          ) : null}
        </div>
      </section>
    </AnchoredPopover>
  );
}
