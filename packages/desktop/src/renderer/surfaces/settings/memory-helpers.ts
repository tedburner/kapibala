/** 页面侧只校验单层 Markdown 文件名；目录穿越与绝对路径仍由宿主存储层二次拒绝。 */
export const NOTE_NAME_RE = /^[A-Za-z0-9._-]+\.md$/;

/** 主索引文件名；主题笔记不得占用同名。 */
export const INDEX_PATH = 'MEMORY.md';

/** 千分位数字，用于注入水位与笔记体量展示。 */
export function formatCount(value: number): string {
  return value.toLocaleString('zh-CN');
}

/** 超出注入预算时返回 warning，驱动水位徽标切换警示色。 */
export function usageTone(used: number, limit: number): 'neutral' | 'warning' {
  return used > limit ? 'warning' : 'neutral';
}
