import type { WorkspaceHistoryPage, WorkspaceSpace } from '../../stores/index.js';

/** 侧栏项目分组支持的四种排序模式。 */
export type WorkspaceSortMode = 'manual' | 'recent' | 'created' | 'title';

/** 侧栏项目排序偏好（渲染进程内存态保持，严格遵守 017 零浏览器存储门禁）。 */
export interface WorkspaceSortPreference {
  readonly mode: WorkspaceSortMode;
  readonly manualOrder: readonly string[];
}

let inMemorySortPref: WorkspaceSortPreference = Object.freeze({
  mode: 'manual',
  manualOrder: [],
});

/** 读取当前窗口内的项目排序偏好。 */
export function loadWorkspaceSortPreference(): WorkspaceSortPreference {
  return inMemorySortPref;
}

/** 更新当前窗口内的项目排序偏好。 */
export function saveWorkspaceSortPreference(pref: WorkspaceSortPreference): void {
  inMemorySortPref = {
    mode: pref.mode,
    manualOrder: pref.manualOrder.slice(0, 200),
  };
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
 * - `recent` 按空间内最新会话活动时间倒序；`created` 按原始登记倒序；`title` 按本地化名称升序。
 */
export function sortWorkspaceSpaces(
  spaces: readonly WorkspaceSpace[],
  pref: WorkspaceSortPreference,
  histories?: Readonly<Record<string, WorkspaceHistoryPage>>,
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
      const ia = orderIndex.get(a.id);
      const ib = orderIndex.get(b.id);
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return (originalIndex.get(a.id) ?? 0) - (originalIndex.get(b.id) ?? 0);
    });
  } else if (pref.mode === 'recent') {
    projects.sort((a, b) => {
      const diff = latestActivityOf(b.id, histories) - latestActivityOf(a.id, histories);
      return diff !== 0 ? diff : (originalIndex.get(a.id) ?? 0) - (originalIndex.get(b.id) ?? 0);
    });
  } else if (pref.mode === 'created') {
    projects.sort((a, b) => (originalIndex.get(b.id) ?? 0) - (originalIndex.get(a.id) ?? 0));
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
