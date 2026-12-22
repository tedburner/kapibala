import { useMemo, useState } from 'react';
import { formatActivityTimestamp } from '../../../shared/i18n/index.js';
import { useI18n } from '../../i18n.js';
import { useSettingsStore } from '../../stores/index.js';
import type {
  WorkspaceHierarchyNode,
  WorkspaceHierarchyView,
  WorkspaceHistoryPage,
  WorkspaceSpace,
} from '../../stores/index.js';
import {
  ActionMenu,
  type ActionMenuEntry,
  Badge,
  Button,
  Icon,
  IconButton,
} from '../../ui/index.js';
import { WorkspaceSessionRow } from './WorkspaceSessionRow.js';
import {
  type WorkspaceSortMode,
  reorderManualWorkspaceIds,
  sortWorkspaceSpaces,
} from './workspace-sort.js';

/**
 * 格式化历史会话相对活动时间；非法或零时间戳返回空串，绝不伪造「刚刚」（017 §6.1）。
 */
export function formatRelativeActivityTime(timestamp: number, now = Date.now()): string {
  return formatActivityTimestamp(timestamp, 'relative', 'zh-CN', now);
}

/**
 * `WorkspaceTree` 入参契约（017 §6.1）：
 * - 空临时分组强制整组隐藏（严禁渲染「暂无临时对话」）；
 * - 会话行锁定 `16px minmax(0, 1fr) auto` 三列网格与单一尾槽（常态时间/状态，悬停或聚焦切换为 `···` 菜单）；
 * - 本地 `/delegate` 子会话以 `↳ <taskName>` 缩进挂载于父会话下方，独立 Worktree 会话附带 `⎇ <branch>` 次级行。
 */
export interface WorkspaceTreeProps {
  readonly spaces: readonly WorkspaceSpace[];
  readonly hierarchies: Readonly<Record<string, WorkspaceHierarchyView>>;
  readonly historiesByWorkspace?: Readonly<Record<string, WorkspaceHistoryPage>>;
  readonly activeWorkspaceId?: string | null;
  readonly activeSessionKey?: string | null;
  readonly expandedWorkspaces?: Readonly<Record<string, boolean>>;
  readonly onToggleWorkspace: (workspaceId: string) => void;
  readonly onSelectWorkspace: (space: WorkspaceSpace) => void;
  readonly onCreateProject?: () => void;
  readonly onNewInWorkspace?: (space: WorkspaceSpace) => void;
  readonly onSelectSession: (node: WorkspaceHierarchyNode) => void;
  readonly onRenameSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onTogglePinSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onArchiveSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onDeleteSession?: (node: WorkspaceHierarchyNode) => void;
  readonly onPageChange?: (space: WorkspaceSpace, page: number) => void;
  readonly onOpenInEditor?: (space: WorkspaceSpace) => void;
  readonly onRevealInFolder?: (space: WorkspaceSpace) => void;
}

/**
 * 工作区与层级会话树（`WorkspaceTree`）：承载多项目空间折叠、排序与拖拽、委派子代理层级缩进与 Worktree 分支副行。
 */
export function WorkspaceTree({
  spaces,
  hierarchies,
  historiesByWorkspace,
  activeWorkspaceId,
  activeSessionKey,
  expandedWorkspaces,
  onToggleWorkspace,
  onSelectWorkspace,
  onCreateProject,
  onNewInWorkspace,
  onSelectSession,
  onRenameSession,
  onTogglePinSession,
  onArchiveSession,
  onDeleteSession,
  onPageChange,
  onOpenInEditor,
  onRevealInFolder,
}: WorkspaceTreeProps) {
  const { t } = useI18n();
  const saved = useSettingsStore((s) => s.general.workspaceSort);
  const [local, setLocal] = useState<{ mode: WorkspaceSortMode; manualOrder: string[] }>();
  const sortPref = local ?? saved ?? { mode: 'manual' as const, manualOrder: [] };
  const setSortPref = (next: typeof sortPref) => {
    if (spaces.some((sp) => sp.kind === 'project' && !sp.recentId)) {
      setLocal(next);
      return;
    }
    void useSettingsStore
      .getState()
      .updatePreferences({ general: { workspaceSort: next } })
      .catch(() => setLocal(next));
  };
  const [draggedSpaceId, setDraggedSpaceId] = useState<string | null>(null);

  const sortedSpaces = useMemo(
    () => sortWorkspaceSpaces(spaces, sortPref, historiesByWorkspace, hierarchies),
    [spaces, sortPref, historiesByWorkspace, hierarchies],
  );

  const updateSortMode = (mode: WorkspaceSortMode) => {
    const next = { ...sortPref, mode };
    setSortPref(next);
  };

  const handleDropSpace = (targetId: string) => {
    if (!draggedSpaceId || draggedSpaceId === targetId) return;
    const currentProjectIds = sortedSpaces
      .filter((s) => s.kind !== 'default')
      .map((s) => s.recentId ?? s.id);
    const nextOrder = reorderManualWorkspaceIds(currentProjectIds, draggedSpaceId, targetId);
    const next = { mode: 'manual' as const, manualOrder: nextOrder };
    setSortPref(next);
    setDraggedSpaceId(null);
  };

  const handleOpenEditor = (space: WorkspaceSpace) => {
    if (onOpenInEditor) {
      onOpenInEditor(space);
      return;
    }
    void window.kapibala?.app.openInEditor?.({ rootPath: space.root }).catch(() => {});
  };

  const handleRevealFolder = (space: WorkspaceSpace) => {
    if (onRevealInFolder) {
      onRevealInFolder(space);
      return;
    }
    void window.kapibala?.app.revealInFolder?.({ rootPath: space.root }).catch(() => {});
  };

  const sortMenuItems: ActionMenuEntry[] = [
    {
      id: 'sort-manual',
      label: t('rail.sortManual'),
      icon: sortPref.mode === 'manual' ? 'check' : undefined,
      onSelect: () => updateSortMode('manual'),
    },
    {
      id: 'sort-recent',
      label: t('rail.sortRecent'),
      icon: sortPref.mode === 'recent' ? 'check' : undefined,
      onSelect: () => updateSortMode('recent'),
    },
    {
      id: 'sort-created',
      label: t('rail.sortCreated'),
      icon: sortPref.mode === 'created' ? 'check' : undefined,
      onSelect: () => updateSortMode('created'),
    },
    {
      id: 'sort-title',
      label: t('rail.sortTitle'),
      icon: sortPref.mode === 'title' ? 'check' : undefined,
      onSelect: () => updateSortMode('title'),
    },
  ];

  const allTemporary = sortedSpaces.flatMap((space) => {
    const view = hierarchies[space.id];
    return view?.showTemporaryGroup ? view.temporaryNodes : [];
  });

  return (
    <div className="flex flex-col gap-3">
      {allTemporary.length > 0 ? (
        <div className="kpbl-workspace-group">
          <div className="kpbl-section-heading">
            <span>{t('rail.temporaryGroup')}</span>
            <span className="tabular-nums">{allTemporary.length}</span>
          </div>
          {allTemporary.map((node) => (
            <WorkspaceSessionRow
              key={node.sessionKey}
              node={node}
              activeSessionKey={activeSessionKey}
              onSelectSession={onSelectSession}
            />
          ))}
        </div>
      ) : null}

      <div className="kpbl-workspace-group">
        <div className="kpbl-section-heading">
          <span>{t('rail.workspacesGroup')}</span>
          <span className="inline-flex items-center gap-0.5">
            {sortedSpaces.length > 1 ? (
              <ActionMenu
                label={t('rail.sortProjectsAria')}
                items={sortMenuItems}
                renderTrigger={(triggerProps) => (
                  <IconButton
                    size="xs"
                    icon="sliders"
                    aria-label={t('rail.sortProjectsAria')}
                    aria-haspopup={triggerProps['aria-haspopup']}
                    aria-expanded={triggerProps['aria-expanded']}
                    onClick={triggerProps.toggle}
                  />
                )}
              />
            ) : null}
            {onCreateProject ? (
              <IconButton
                size="xs"
                icon="folder-plus"
                aria-label={t('rail.addProjectAria')}
                onClick={onCreateProject}
              />
            ) : null}
          </span>
        </div>

        {sortedSpaces.map((space) => {
          const isOpen = expandedWorkspaces?.[space.id] ?? space.id === activeWorkspaceId;
          const view = hierarchies[space.id];
          const rootNodes = view?.rootNodes ?? [];
          const canDragSpace = sortPref.mode === 'manual' && space.kind !== 'default';
          const spaceMenuItems: ActionMenuEntry[] = [
            {
              id: 'open-editor',
              label: t('rail.openInEditor'),
              icon: 'code',
              onSelect: () => handleOpenEditor(space),
            },
            {
              id: 'reveal-folder',
              label: t('rail.revealInFolder'),
              icon: 'folder-open',
              onSelect: () => handleRevealFolder(space),
            },
          ];

          return (
            <div
              key={space.id}
              className="kpbl-workspace-group"
              draggable={canDragSpace}
              onDragStart={
                canDragSpace ? () => setDraggedSpaceId(space.recentId ?? space.id) : undefined
              }
              onDragOver={
                canDragSpace
                  ? (e) => {
                      e.preventDefault();
                    }
                  : undefined
              }
              onDrop={
                canDragSpace
                  ? (e) => {
                      e.preventDefault();
                      handleDropSpace(space.recentId ?? space.id);
                    }
                  : undefined
              }
              onDragEnd={() => setDraggedSpaceId(null)}
            >
              <div className="kpbl-space-header">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  aria-label={space.name}
                  title={space.root}
                  className="kpbl-space-toggle"
                  onClick={() => onToggleWorkspace(space.id)}
                >
                  <Icon name={isOpen ? 'caret-down' : 'caret-right'} size={13} />
                  <span className="min-w-0 truncate">{space.name}</span>
                </button>
                <span className="inline-flex items-center gap-1">
                  {!space.trusted ? <Badge tone="warning">{t('rail.untrusted')}</Badge> : null}
                  {space.trusted &&
                  (onOpenInEditor ||
                    onRevealInFolder ||
                    (typeof window !== 'undefined' &&
                      Boolean(window.kapibala?.app.openInEditor))) ? (
                    <ActionMenu
                      label={space.name}
                      items={spaceMenuItems}
                      renderTrigger={(triggerProps) => (
                        <IconButton
                          size="xs"
                          icon="dots-three"
                          aria-label={`${space.name} ${t('rail.openInEditor')}`}
                          aria-haspopup={triggerProps['aria-haspopup']}
                          aria-expanded={triggerProps['aria-expanded']}
                          onClick={triggerProps.toggle}
                        />
                      )}
                    />
                  ) : null}
                  {space.trusted && onNewInWorkspace ? (
                    <IconButton
                      size="xs"
                      icon="plus"
                      aria-label={t('rail.newInWorkspaceAria', { name: space.name })}
                      onClick={() => onNewInWorkspace(space)}
                    />
                  ) : (
                    <span className="px-1 text-xs tabular-nums">{rootNodes.length}</span>
                  )}
                </span>
              </div>

              {isOpen && rootNodes.length > 0 ? (
                <div className="flex flex-col gap-0.5">
                  {rootNodes.map((node) => (
                    <WorkspaceSessionRow
                      key={node.sessionKey}
                      node={node}
                      activeSessionKey={activeSessionKey}
                      onSelectSession={onSelectSession}
                      onRenameSession={onRenameSession}
                      onTogglePinSession={onTogglePinSession}
                      onArchiveSession={onArchiveSession}
                      onDeleteSession={onDeleteSession}
                    />
                  ))}
                  {(() => {
                    const pageInfo = historiesByWorkspace?.[space.id];
                    if (!pageInfo || pageInfo.pages <= 1 || !onPageChange) return null;
                    return (
                      <div className="kpbl-tree-pager">
                        <Button
                          size="xs"
                          variant="ghost"
                          leadingIcon="caret-left"
                          disabled={pageInfo.page <= 1}
                          onClick={() => onPageChange(space, pageInfo.page - 1)}
                        >
                          {t('rail.prevPage')}
                        </Button>
                        <span className="kpbl-tree-pager-count">
                          {pageInfo.page} / {pageInfo.pages}
                        </span>
                        <Button
                          size="xs"
                          variant="ghost"
                          trailingIcon="caret-right"
                          disabled={pageInfo.page >= pageInfo.pages}
                          onClick={() => onPageChange(space, pageInfo.page + 1)}
                        >
                          {t('rail.nextPage')}
                        </Button>
                      </div>
                    );
                  })()}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
