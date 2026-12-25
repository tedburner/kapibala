import type { ViewExternalConfigChoice } from '@kiturone/kapibala-host/view-model';
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PickerHarnessOption, SelectedExternalHarness } from './ModelHarnessPicker.js';

/** Kapibala 本地会话四档角色选择项。 */
export const NATIVE_ROLE_CHOICES: readonly ViewExternalConfigChoice[] = [
  { value: 'default', name: '默认' },
  { value: 'planning', name: '规划' },
  { value: 'execution', name: '执行' },
  { value: 'fast', name: '快速' },
];

/** 提取括号前精简模式名称，避免底栏胶囊过长。 */
export function compactPickerMode(raw: string): string {
  return /^([^(（]+?)\s*[（(]/.exec(raw)?.[1]?.trim() || raw.trim();
}

/** 去除模型名前重复的外部代理前缀（如 `codex/o4-mini` → `o4-mini`）。 */
export function compactPickerBadge(raw: string, id: string): string {
  return raw.toLowerCase().startsWith(`${id.toLowerCase()}/`) && raw.length > id.length + 1
    ? raw.slice(id.length + 1)
    : raw;
}

/** 合并外部代理子模型、推理强度与运行模式覆盖项；`reset` 时重置为默认配置。 */
export function mergeHarnessSelection(
  target: PickerHarnessOption,
  prev: SelectedExternalHarness | undefined,
  patch: Partial<SelectedExternalHarness> & { readonly reset?: boolean },
): SelectedExternalHarness {
  if (patch.reset) return { id: target.id, name: target.name };
  const base = prev?.id === target.id ? prev : undefined;
  const modelId = patch.modelId ?? base?.modelId;
  const thought = patch.thoughtLevel ?? base?.thoughtLevel;
  const modeId = patch.modeId ?? base?.modeId;
  const modeName = patch.modeName ?? base?.modeName;
  return {
    id: target.id,
    name: target.name,
    ...(modelId ? { modelId, modelName: patch.modelName ?? base?.modelName ?? modelId } : {}),
    ...(thought
      ? {
          thoughtLevel: thought,
          thoughtLevelName: patch.thoughtLevelName ?? base?.thoughtLevelName ?? thought,
        }
      : {}),
    ...(modeId ? { modeId, ...(modeName ? { modeName } : {}) } : {}),
  };
}

/** 模型/代理选择器单行可导航候选项最小契约。 */
export interface ModelPickerNavRow {
  readonly key: string;
  readonly keepOpen: boolean;
  readonly onPick: () => void;
}

/**
 * 在 `[0, count)` 区间内按方向步进模型选择器高亮索引并循环首尾；
 * 列表为空时返回 `-1`，当前未高亮时 `ArrowDown` 落首项、`ArrowUp` 落末项。
 */
export function stepPickerHighlightIndex(
  currentIndex: number,
  count: number,
  delta: 1 | -1,
): number {
  if (count <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= count) {
    return delta === 1 ? 0 : count - 1;
  }
  return (currentIndex + delta + count) % count;
}

/** `useModelPickerNavigation` 入参契约。 */
export interface UseModelPickerNavigationOptions {
  readonly open: boolean;
  readonly rows: readonly ModelPickerNavRow[];
  readonly selectedKey: string;
  readonly searching: boolean;
  readonly onClose: () => void;
}

/**
 * 模型与外部代理选择器键盘导航 Hook：
 * - 搜索框与列表共用 `ArrowDown` / `ArrowUp` / `Home` / `End` 循环高亮与 `Enter` 选定；
 * - 高亮切换后自动调用 `scrollIntoView({ block: 'nearest' })` 防止长列表越界失焦；
 * - 输入法组合态（`isComposing`）下跳过快捷键处理，避免打断中文拼音选词。
 */
export function useModelPickerNavigation({
  open,
  rows,
  selectedKey,
  searching,
  onClose,
}: UseModelPickerNavigationOptions) {
  const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const rowSignature = useMemo(() => rows.map((row) => row.key).join('\0'), [rows]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 依赖 rowSignature 与 open/searching/selectedKey 同步初始高亮，避免每轮渲染重复重置。
  useEffect(() => {
    if (!open || rows.length === 0) {
      setHighlightedIndex(-1);
      return;
    }
    if (searching) {
      setHighlightedIndex(0);
      return;
    }
    const matchedIndex = rows.findIndex((row) => row.key === selectedKey);
    setHighlightedIndex(matchedIndex >= 0 ? matchedIndex : 0);
  }, [open, rowSignature, searching, selectedKey]);

  const highlightedKey =
    highlightedIndex >= 0 && highlightedIndex < rows.length
      ? (rows[highlightedIndex]?.key ?? '')
      : '';

  useEffect(() => {
    if (!open || !highlightedKey) return;
    itemRefs.current.get(highlightedKey)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, highlightedKey]);

  const bindRowRef = useCallback(
    (key: string) => (node: HTMLButtonElement | null) => {
      if (node) itemRefs.current.set(key, node);
      else itemRefs.current.delete(key);
    },
    [],
  );

  const handleNavigationKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if ((event.nativeEvent as { isComposing?: boolean } | undefined)?.isComposing) return;
      if (rows.length === 0) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setHighlightedIndex((prev) => stepPickerHighlightIndex(prev, rows.length, 1));
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        setHighlightedIndex((prev) => stepPickerHighlightIndex(prev, rows.length, -1));
      } else if (event.key === 'Home') {
        event.preventDefault();
        setHighlightedIndex(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        setHighlightedIndex(rows.length - 1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        const target =
          highlightedIndex >= 0 && highlightedIndex < rows.length
            ? rows[highlightedIndex]
            : rows[0];
        if (!target) return;
        target.onPick();
        if (searching || !target.keepOpen) onClose();
      }
    },
    [highlightedIndex, onClose, rows, searching],
  );

  return {
    highlightedIndex,
    highlightedKey,
    setHighlightedIndex,
    bindRowRef,
    handleNavigationKeyDown,
  };
}
