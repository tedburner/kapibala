import { useId, useMemo, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { AnchoredPopover, Button, Icon, SearchField, Switch, TextField } from '../../ui/index.js';

/** `WorktreePopover` 入参契约：支持切换/新建本地分支，以及新建会话时开启隔离 Worktree 开发。 */
export interface WorktreePopoverProps {
  readonly enabled: boolean;
  readonly allowWorktreeToggle?: boolean;
  readonly branch: string;
  readonly baseRef?: string;
  readonly currentBranch?: string;
  readonly branches?: readonly string[];
  readonly workspaceName?: string;
  readonly disabled?: boolean;
  readonly onToggle: () => void;
  readonly onBranchChange: (branch: string) => void;
  readonly onBaseRefChange?: (baseRef: string) => void;
  readonly onCheckoutBranch?: (branch: string, create?: boolean) => Promise<boolean>;
}

/**
 * 底栏分支与工作树设置弹出层：
 * - 新建会话与历史普通会话均可直接切换本地分支或新建并切到新分支；
 * - 新建会话额外提供「新建工作树」开关，开启后按所选基线分支与可选名称创建隔离 Worktree。
 */
export function WorktreePopover({
  enabled,
  allowWorktreeToggle = true,
  branch,
  baseRef = '',
  currentBranch,
  branches = [],
  workspaceName,
  disabled = false,
  onToggle,
  onBranchChange,
  onBaseRefChange,
  onCheckoutBranch,
}: WorktreePopoverProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [switching, setSwitching] = useState(false);
  const titleId = useId();
  const switchId = useId();

  const trimmedBranch = branch.trim();
  const activeBase = (enabled ? baseRef.trim() : '') || currentBranch || branches[0];
  const triggerLabel = enabled
    ? trimmedBranch ||
      (activeBase
        ? `${activeBase} · ${t('composer.worktreeToggle')}`
        : t('composer.worktreeToggle'))
    : activeBase || t('composer.worktreeCurrentBranch');

  const trimmedQuery = query.trim();
  const filteredBranches = useMemo(() => {
    const q = trimmedQuery.toLowerCase();
    if (!q) return branches;
    return branches.filter((name) => name.toLowerCase().includes(q));
  }, [branches, trimmedQuery]);
  const canCreateFromQuery =
    Boolean(onCheckoutBranch) &&
    !enabled &&
    Boolean(trimmedQuery) &&
    !branches.some((name) => name === trimmedQuery);

  const handleSelectBranch = async (name: string): Promise<void> => {
    if (switching) return;
    if (enabled) {
      onBaseRefChange?.(name === currentBranch ? '' : name);
      return;
    }
    if (!onCheckoutBranch || name === currentBranch) {
      setOpen(false);
      return;
    }
    setSwitching(true);
    try {
      const ok = await onCheckoutBranch(name, false);
      if (ok) {
        onBaseRefChange?.('');
        setOpen(false);
      }
    } finally {
      setSwitching(false);
    }
  };

  const handleCreateBranch = async (): Promise<void> => {
    if (!onCheckoutBranch || !trimmedQuery || switching) return;
    setSwitching(true);
    try {
      const ok = await onCheckoutBranch(trimmedQuery, true);
      if (ok) {
        onBaseRefChange?.('');
        setQuery('');
        setOpen(false);
      }
    } finally {
      setSwitching(false);
    }
  };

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
        {branches.length > 0 || onCheckoutBranch ? (
          <>
            <SearchField
              placeholder={
                onCheckoutBranch && !enabled
                  ? t('composer.worktreeSearchOrCreate')
                  : t('composer.worktreeSearchBranches')
              }
              value={query}
              onValueChange={setQuery}
            />
            {workspaceName ? (
              <div className="kpbl-wt-space-label">
                <Icon name="folder" size={13} />
                <span className="truncate">{workspaceName}</span>
              </div>
            ) : null}
            <div className="kpbl-wt-branch-list">
              {filteredBranches.map((name) => {
                const selected = name === activeBase;
                return (
                  <button
                    key={name}
                    type="button"
                    disabled={switching}
                    className="kpbl-wt-branch-item"
                    data-selected={selected ? 'true' : undefined}
                    onClick={() => void handleSelectBranch(name)}
                  >
                    <Icon name="git-branch" size={14} />
                    <span className="kpbl-wt-branch-name">{name}</span>
                    {selected ? <Icon name="check" size={14} /> : null}
                  </button>
                );
              })}
              {canCreateFromQuery ? (
                <button
                  type="button"
                  disabled={switching}
                  className="kpbl-wt-branch-item kpbl-wt-branch-create"
                  onClick={() => void handleCreateBranch()}
                >
                  <Icon name="plus" size={14} />
                  <span className="kpbl-wt-branch-name">
                    {t('composer.worktreeCreateBranch', { branch: trimmedQuery })}
                  </span>
                </button>
              ) : filteredBranches.length === 0 ? (
                <div className="kpbl-wt-empty">{t('composer.worktreeEmptyBranches')}</div>
              ) : null}
            </div>
            {allowWorktreeToggle ? <div className="kpbl-wt-divider" /> : null}
          </>
        ) : null}
        {allowWorktreeToggle ? (
          <>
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
          </>
        ) : (
          <span id={titleId} className="sr-only">
            {t('composer.worktreeBranchLabel')}
          </span>
        )}
      </section>
    </AnchoredPopover>
  );
}
