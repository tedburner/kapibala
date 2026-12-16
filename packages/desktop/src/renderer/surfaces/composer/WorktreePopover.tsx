import { useId, useMemo, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { AnchoredPopover, Button, Icon, SearchField, Switch, TextField } from '../../ui/index.js';

/** `WorktreePopover` 入参契约：把本地分支清单、工作树开关与可选分支名收进底栏分支弹出层。 */
export interface WorktreePopoverProps {
  readonly enabled: boolean;
  readonly branch: string;
  readonly baseRef?: string;
  readonly currentBranch?: string;
  readonly branches?: readonly string[];
  readonly workspaceName?: string;
  readonly disabled?: boolean;
  readonly onToggle: () => void;
  readonly onBranchChange: (branch: string) => void;
  readonly onBaseRefChange?: (baseRef: string) => void;
}

/**
 * 新建会话底栏的分支与工作树设置弹出层：
 * 位置紧邻工作区选择器（对齐 Antigravity 布局），上方展示本地 Git 分支列表（支持检索切换基线分支），
 * 下方采用「更多设置 + 新建工作树开关 + 可选分支名」的紧凑结构。
 */
export function WorktreePopover({
  enabled,
  branch,
  baseRef = '',
  currentBranch,
  branches = [],
  workspaceName,
  disabled = false,
  onToggle,
  onBranchChange,
  onBaseRefChange,
}: WorktreePopoverProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const titleId = useId();
  const switchId = useId();

  const trimmedBranch = branch.trim();
  const activeBase = baseRef.trim() || currentBranch || branches[0];
  const triggerLabel = enabled
    ? trimmedBranch ||
      (activeBase
        ? `${activeBase} · ${t('composer.worktreeToggle')}`
        : t('composer.worktreeToggle'))
    : activeBase || t('composer.worktreeCurrentBranch');

  const filteredBranches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return branches;
    return branches.filter((name) => name.toLowerCase().includes(q));
  }, [branches, query]);

  return (
    <AnchoredPopover
      open={open && !disabled}
      onOpenChange={(next) => {
        if (!disabled) {
          setOpen(next);
          if (!next) setQuery('');
        }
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
        {branches.length > 0 ? (
          <>
            {branches.length > 5 ? (
              <SearchField
                placeholder={t('composer.worktreeSearchBranches')}
                value={query}
                onValueChange={setQuery}
              />
            ) : null}
            {workspaceName ? (
              <div className="kpbl-wt-space-label">
                <Icon name="folder" size={13} />
                <span className="truncate">{workspaceName}</span>
              </div>
            ) : null}
            <div className="kpbl-wt-branch-list">
              {filteredBranches.length > 0 ? (
                filteredBranches.map((name) => {
                  const selected = name === activeBase;
                  return (
                    <button
                      key={name}
                      type="button"
                      className="kpbl-wt-branch-item"
                      data-selected={selected ? 'true' : undefined}
                      onClick={() => onBaseRefChange?.(name === currentBranch ? '' : name)}
                    >
                      <Icon name="git-branch" size={14} />
                      <span className="kpbl-wt-branch-name">{name}</span>
                      {selected ? <Icon name="check" size={14} /> : null}
                    </button>
                  );
                })
              ) : (
                <div className="kpbl-wt-empty">{t('composer.worktreeEmptyBranches')}</div>
              )}
            </div>
            <div className="kpbl-wt-divider" />
          </>
        ) : null}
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
        {enabled ? (
          <div className="kpbl-wt-popover-branch">
            <div className="kpbl-wt-popover-row">
              <span className="kpbl-wt-popover-label">
                <Icon name="git-branch" size={14} />
                <span>{t('composer.worktreeBranchLabel')}</span>
              </span>
              <span className="kpbl-wt-popover-value">
                {trimmedBranch || t('composer.worktreeAutoBranch')}
              </span>
            </div>
            <TextField
              mono
              className="kpbl-wt-branch-input"
              aria-label={t('composer.worktreeBranchAria')}
              placeholder={t('composer.worktreeBranchPlaceholder')}
              value={branch}
              onValueChange={onBranchChange}
            />
          </div>
        ) : null}
      </section>
    </AnchoredPopover>
  );
}
