import { useState } from 'react';
import { formatActivityTimestamp } from '../../../shared/i18n/index.js';
import { useI18n } from '../../i18n.js';
import { type WorkspaceHierarchyNode, useSettingsStore } from '../../stores/index.js';
import {
  ActionMenu,
  type ActionMenuEntry,
  Badge,
  Icon,
  IconButton,
  StatusDot,
} from '../../ui/index.js';
import { KPBL_SESSION_DRAG_MIME } from './SplitPaneContainer.js';
import { dispatchOpenSplitSession } from './useSplitPaneState.js';

/** `WorkspaceSessionRow` 入参契约：单条会话树节点（含 hover 快捷归档按钮与 `···` 更多菜单）。 */
export interface WorkspaceSessionRowProps {
  readonly node: WorkspaceHierarchyNode;
  readonly activeSessionKey?: string | null;
  readonly isChild?: boolean;
  readonly onSelectSession: (node: WorkspaceHierarchyNode) => void;
  readonly onRenameSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onTogglePinSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onArchiveSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onDeleteSession?: (node: WorkspaceHierarchyNode) => void;
}

/** 侧栏单条会话行组件：常态显示状态/时间，hover/聚焦时并排露出快捷归档按钮与 `···` 菜单。 */
export function WorkspaceSessionRow({
  node,
  activeSessionKey,
  isChild = false,
  onSelectSession,
  onRenameSession,
  onTogglePinSession,
  onArchiveSession,
  onDeleteSession,
}: WorkspaceSessionRowProps) {
  const { locale, t } = useI18n();
  const timeFormat = useSettingsStore((s) => s.general.timeFormat);
  const [menuOpen, setMenuOpen] = useState(false);
  const active = node.sessionKey === activeSessionKey;
  const displayTitle =
    isChild && node.delegationTaskName ? `↳ ${node.delegationTaskName}` : node.title;
  const localizedStatus = (() => {
    if (!node.statusText || locale !== 'en') return node.statusText;
    const m = /^待审批\s+(\d+)$/.exec(node.statusText);
    if (m) return t('rail.statusApprovalCount', { count: Number(m[1]) });
    if (node.statusText === '待审批') return t('rail.waitingApproval');
    if (node.statusText === '运行中') return t('rail.statusRunning');
    if (node.statusText === '✓ 完成') return t('rail.statusDone');
    if (node.statusText === '失败') return t('rail.statusFailed');
    return node.statusText;
  })();
  const tailText =
    localizedStatus ?? formatActivityTimestamp(node.lastActivityAt, timeFormat, locale);

  const menuEntries: ActionMenuEntry[] = [
    {
      id: 'split-right',
      label: '在右侧分屏打开',
      icon: 'split-horizontal',
      onSelect: () => dispatchOpenSplitSession(node.sessionKey),
    },
  ];
  if (node.canRename && onRenameSession) {
    menuEntries.push({
      id: 'rename',
      label: t('rail.rename'),
      icon: 'pencil',
      onSelect: () => onRenameSession(node),
    });
  }
  if (node.canPin && onTogglePinSession) {
    menuEntries.push({
      id: 'pin',
      label: node.pinned ? t('rail.unpin') : t('rail.pin'),
      icon: node.pinned ? 'push-pin-slash' : 'push-pin',
      onSelect: () => onTogglePinSession(node),
    });
  }
  if (onArchiveSession) {
    menuEntries.push({
      id: 'archive',
      label: t('rail.archive'),
      icon: 'archive',
      disabled: !node.canArchive,
      onSelect: () => onArchiveSession(node),
    });
  }
  if (onDeleteSession) {
    if (menuEntries.length > 0) {
      menuEntries.push({ type: 'separator', id: 'sep-danger' });
    }
    menuEntries.push({
      id: 'delete',
      label: t('rail.delete'),
      icon: 'trash',
      danger: true,
      onSelect: () => onDeleteSession(node),
    });
  }

  const leadingGlyph = node.liveStatus ? (
    <StatusDot
      status={
        node.liveStatus === 'waiting_approval'
          ? 'waiting_approval'
          : node.liveStatus === 'running'
            ? 'running'
            : 'warning'
      }
    />
  ) : isChild ? (
    <Icon name="arrow-bend-down-left" size={13} />
  ) : node.pinned ? (
    <Icon name="push-pin" size={14} />
  ) : node.kind === 'external' ? (
    <Icon name="plugs-connected" size={14} />
  ) : (
    <Icon name="file-text" size={14} />
  );

  return (
    <div className="kpbl-tree-node">
      <div
        draggable
        onDragStart={(e) => {
          e.dataTransfer?.setData(KPBL_SESSION_DRAG_MIME, node.sessionKey);
          e.dataTransfer.effectAllowed = 'move';
        }}
        data-active={active ? 'true' : undefined}
        data-child={isChild ? 'true' : undefined}
        data-menu-open={menuOpen ? 'true' : undefined}
        className="kpbl-tree-row"
      >
        <span className="inline-flex items-center justify-center">{leadingGlyph}</span>
        <button
          type="button"
          title={node.harnessLabel ? `${node.title} (${node.harnessLabel})` : node.title}
          aria-current={active ? 'page' : undefined}
          className="kpbl-tree-select-btn"
          onClick={() => onSelectSession(node)}
        >
          {displayTitle}
        </button>
        <span className="kpbl-tree-tail">
          <span className="kpbl-tree-tail-meta">
            {node.liveStatus === 'waiting_approval' ? (
              <Badge tone="pulse">{tailText || t('rail.waitingApproval')}</Badge>
            ) : (
              tailText
            )}
          </span>
          {onArchiveSession || menuEntries.length > 0 ? (
            <span className="kpbl-tree-tail-menu">
              {onArchiveSession ? (
                <IconButton
                  size="xs"
                  icon="archive"
                  tabIndex={-1}
                  disabled={!node.canArchive}
                  title={
                    node.canArchive
                      ? t('rail.quickArchiveAria', { title: node.title })
                      : t('rail.quickArchiveDisabledTip')
                  }
                  aria-label={t('rail.quickArchiveAria', { title: node.title })}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (node.canArchive) onArchiveSession(node);
                  }}
                />
              ) : null}
              {menuEntries.length > 0 ? (
                <ActionMenu
                  label={t('rail.sessionActionsAria', { title: node.title })}
                  open={menuOpen}
                  onOpenChange={setMenuOpen}
                  items={menuEntries}
                  renderTrigger={(triggerProps) => (
                    <IconButton
                      size="xs"
                      icon="dots-three"
                      aria-label={t('rail.sessionActionsAria', { title: node.title })}
                      aria-haspopup={triggerProps['aria-haspopup']}
                      aria-expanded={triggerProps['aria-expanded']}
                      onClick={triggerProps.toggle}
                    />
                  )}
                />
              ) : null}
            </span>
          ) : null}
        </span>
      </div>

      {node.worktree ? (
        <div className="kpbl-tree-subrow">
          <span>{`⎇ ${node.worktree.branch}`}</span>
          {node.diffSummary ? (
            <span>{`+${node.diffSummary.additions} −${node.diffSummary.deletions}`}</span>
          ) : null}
        </div>
      ) : null}

      {node.children.length > 0
        ? node.children.map((child) => (
            <WorkspaceSessionRow
              key={child.sessionKey}
              node={child}
              activeSessionKey={activeSessionKey}
              isChild={true}
              onSelectSession={onSelectSession}
              onRenameSession={onRenameSession}
              onTogglePinSession={onTogglePinSession}
              onArchiveSession={onArchiveSession}
              onDeleteSession={onDeleteSession}
            />
          ))
        : null}
    </div>
  );
}
