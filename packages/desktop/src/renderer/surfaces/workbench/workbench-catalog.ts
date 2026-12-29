import type { TranslationKey } from '../../../shared/i18n/index.js';
import {
  WORKBENCH_TAB_LABELS,
  WORKBENCH_TAB_ORDER,
  type WorkbenchPanelKind,
} from '../../stores/index.js';
import type { IconName } from '../../ui/index.js';

/** 工作台标签图标唯一映射：头部标签与目录条目共用同一套语义图标。 */
export const WORKBENCH_TAB_ICONS: Readonly<Record<WorkbenchPanelKind, IconName>> = {
  context: 'pulse',
  files: 'file-code',
  diff: 'git-diff',
  terminal: 'terminal',
  swarm: 'git-branch',
  inspector: 'sliders',
};

/** 工作台起始页与 `+` 菜单共用的单一目录条目（图标、双语标题、说明与快捷键槽位同源）。 */
export interface WorkbenchCatalogEntry {
  readonly kind: WorkbenchPanelKind;
  readonly icon: IconName;
  readonly labelKey: TranslationKey;
  readonly descriptionKey: TranslationKey;
}

/**
 * 工作台唯一工具目录：起始页卡片与头部 `+` 菜单均从此派生，
 * 避免两处入口出现能力漂移（文档预览已并入文件工作区，不再单列）。
 */
export const WORKBENCH_CATALOG: readonly WorkbenchCatalogEntry[] = [
  {
    kind: 'files',
    icon: 'file-code',
    labelKey: 'workbench.entry.files',
    descriptionKey: 'workbench.entry.filesDesc',
  },
  {
    kind: 'diff',
    icon: 'git-diff',
    labelKey: 'workbench.entry.diff',
    descriptionKey: 'workbench.entry.diffDesc',
  },
  {
    kind: 'terminal',
    icon: 'terminal',
    labelKey: 'workbench.entry.terminal',
    descriptionKey: 'workbench.entry.terminalDesc',
  },
  {
    kind: 'context',
    icon: 'pulse',
    labelKey: 'workbench.entry.context',
    descriptionKey: 'workbench.entry.contextDesc',
  },
  {
    kind: 'inspector',
    icon: 'sliders',
    labelKey: 'workbench.entry.inspector',
    descriptionKey: 'workbench.entry.inspectorDesc',
  },
  {
    kind: 'swarm',
    icon: 'git-branch',
    labelKey: 'workbench.entry.swarm',
    descriptionKey: 'workbench.entry.swarmDesc',
  },
];

/** 解析工作台标签无障碍名：英文走词典、中文直接复用唯一常量，避免双份维护。 */
export function workbenchTabLabels(
  locale: string,
  t: (key: TranslationKey) => string,
): Readonly<Record<WorkbenchPanelKind, string>> {
  if (locale === 'en') {
    return {
      diff: t('workbench.tab.diff'),
      files: t('workbench.tab.files'),
      terminal: t('workbench.tab.terminal'),
      inspector: t('workbench.tab.inspector'),
      swarm: t('workbench.tab.swarm'),
      context: t('workbench.tab.context'),
    };
  }
  return {
    diff: WORKBENCH_TAB_LABELS.diff,
    files: WORKBENCH_TAB_LABELS.files,
    terminal: WORKBENCH_TAB_LABELS.terminal,
    inspector: WORKBENCH_TAB_LABELS.inspector,
    swarm: WORKBENCH_TAB_LABELS.swarm,
    context: WORKBENCH_TAB_LABELS.context,
  };
}

/**
 * 生成与当前平台一致的标签快捷键提示（槽位顺序与目录一致）：
 * macOS 使用 `⌘`，Windows / Linux 使用 `Ctrl+`；无法探测平台时回退 `Ctrl+`。
 */
export function workbenchShortcutLabel(kind: WorkbenchPanelKind, platform?: string): string {
  const slot = WORKBENCH_TAB_ORDER.indexOf(kind);
  if (slot < 0) return '';
  const resolved =
    platform ??
    (typeof document !== 'undefined' ? document.documentElement.dataset.platform : undefined);
  return `${resolved === 'darwin' ? '⌘' : 'Ctrl+'}${slot + 1}`;
}
