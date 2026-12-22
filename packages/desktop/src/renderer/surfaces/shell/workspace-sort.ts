import type {
  WorkspaceHierarchyView,
  WorkspaceHistoryPage,
  WorkspaceSpace,
} from '../../stores/index.js';

/** 侧栏项目分组支持的四种排序模式。 */
export type WorkspaceSortMode = 'manual' | 'recent' | 'created' | 'title';

/** 侧栏项目排序偏好（使用最近项目标识跨重启恢复）。 */
export interface WorkspaceSortPreference {
  readonly mode: WorkspaceSortMode;
  readonly manualOrder: readonly string[];
}

function latestActivityOf(
  spaceId: string,
  histories?: Readonly<Record<string, WorkspaceHistoryPage>>,
): number {
  const items = histories?.[spaceId]?.items;
  if (!items || items.length === 0) return 0;
  let maxTs = 0;
  for (const item of items) {
    if (item.lastActivityAt > maxTs) maxTs = item.lastActivityAt;
  }
  return maxTs;
}

/**
 * 按当前排序模式排列侧栏项目列表：
 * - 默认空间（`kind === 'default'`）始终固定排在最前；
 * - `manual` 模式按 `manualOrder` 顺序排列，未记录的新项目维持原有相对顺序追加在末尾；
 * - `recent` 按空间内最新会话活动时间倒序；`created` 按首次登记时间倒序，未知时间保留相对顺序；`title` 按本地化名称升序。
 */
export function sortWorkspaceSpaces(
  spaces: readonly WorkspaceSpace[],
  pref: WorkspaceSortPreference,
  histories?: Readonly<Record<string, WorkspaceHistoryPage>>,
  trees?: Readonly<Record<string, WorkspaceHierarchyView>>,
): WorkspaceSpace[] {
  if (spaces.length <= 1) return [...spaces];
  const defaults: WorkspaceSpace[] = [];
  const projects: WorkspaceSpace[] = [];
  for (const sp of spaces) {
    if (sp.kind === 'default') defaults.push(sp);
    else projects.push(sp);
  }

  const originalIndex = new Map(projects.map((sp, idx) => [sp.id, idx]));
  if (pref.mode === 'manual') {
    const orderIndex = new Map(pref.manualOrder.map((id, idx) => [id, idx]));
    projects.sort((a, b) => {
      const ia = orderIndex.get(a.recentId ?? a.id);
      const ib = orderIndex.get(b.recentId ?? b.id);
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return (originalIndex.get(a.id) ?? 0) - (originalIndex.get(b.id) ?? 0);
    });
  } else if (pref.mode === 'recent') {
    const latest = (space: WorkspaceSpace) =>
      trees?.[space.id]?.rootNodes.reduce(
        (time, item) => Math.max(time, item.lastActivityAt),
        latestActivityOf(space.id, histories),
      ) ?? latestActivityOf(space.id, histories);
    projects.sort((a, b) => {
      const diff = latest(b) - latest(a);
      return diff !== 0 ? diff : (originalIndex.get(a.id) ?? 0) - (originalIndex.get(b.id) ?? 0);
    });
  } else if (pref.mode === 'created') {
    projects.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  } else if (pref.mode === 'title') {
    projects.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  }

  return [...defaults, ...projects];
}

/** 将 `draggedId` 拖拽移动到 `targetId` 所在位置，返回更新后的项目 ID 顺序数组。 */
export function reorderManualWorkspaceIds(
  currentOrderedIds: readonly string[],
  draggedId: string,
  targetId: string,
): string[] {
  if (draggedId === targetId) return [...currentOrderedIds];
  const list = [...currentOrderedIds];
  const from = list.indexOf(draggedId);
  const to = list.indexOf(targetId);
  if (from < 0 || to < 0) return list;
  const [moved] = list.splice(from, 1);
  if (moved !== undefined) list.splice(to, 0, moved);
  return list;
}
