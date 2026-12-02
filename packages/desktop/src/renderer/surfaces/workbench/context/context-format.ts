import type { ViewContextCategoryKey } from '@kiturone/kapibala-host/view-model';

/**
 * 8 维上下文分类到 `tokens.css` 语义图表令牌的一一映射。
 * 业务视图与 SVG 段仅引用这些 `var(--kpbl-chart-*)` 字符串，严禁硬编码原始色值。
 */
export const CATEGORY_CHART_VARS: Readonly<Record<ViewContextCategoryKey, string>> = Object.freeze({
  system: 'var(--kpbl-chart-1)',
  tools: 'var(--kpbl-chart-2)',
  injections: 'var(--kpbl-chart-3)',
  skills: 'var(--kpbl-chart-4)',
  user: 'var(--kpbl-chart-5)',
  thinking: 'var(--kpbl-chart-6)',
  assistant: 'var(--kpbl-chart-7)',
  toolResults: 'var(--kpbl-chart-8)',
});

/**
 * 紧凑格式化 Token 数量：`< 1000` 保持原整数，`>= 1k` 输出一位小数千分位，`>= 1M` 输出百万位；
 * 遇到非有限值或负数时安全钳制为 `'0'`，防止 NaN 污染 SVG 文本或胶囊宽度。
 */
export function formatContextTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}k`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

/**
 * 带正负符号的增量 Token 格式化：供上下文趋势图「增量」模式标识每步净增或压缩削减幅度。
 */
export function formatSignedDeltaTokens(delta: number): string {
  if (!Number.isFinite(delta) || delta === 0) return '0';
  const prefix = delta > 0 ? '+' : '−';
  return `${prefix}${formatContextTokens(Math.abs(delta))}`;
}

/**
 * 毫秒耗时可读格式化：`< 1000ms` 输出毫秒整数，`< 59.95s` 输出一位小数秒，
 * 更长耗时先四舍五入到整秒再拆分为 `Xm Ys`，防止 `119_600ms` 出现 `"1m 60s"`。
 */
export function formatDurationCompact(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return '0ms';
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  const seconds = durationMs / 1_000;
  if (seconds < 59.95) return `${seconds.toFixed(1)}s`;
  const totalSeconds = Math.round(durationMs / 1_000);
  const mins = Math.floor(totalSeconds / 60);
  const remSec = totalSeconds % 60;
  return `${mins}m ${remSec}s`;
}

/**
 * 紧凑格式化输出吞吐率（不含 `tok/s` 单位）：`< 1000` 四舍五入为整数，
 * `>= 1000` 压缩为 `Xk`（保留一位小数），避免亚 10ms 极速响应显示 `52500 tok/s`。
 */
export function formatThroughputCompact(tokPerSec: number): string {
  if (!Number.isFinite(tokPerSec) || tokPerSec <= 0) return '0';
  if (tokPerSec >= 1_000_000) return `${(tokPerSec / 1_000_000).toFixed(1)}M`;
  if (tokPerSec >= 1_000) return `${(tokPerSec / 1_000).toFixed(1)}k`;
  return String(Math.round(tokPerSec));
}

/**
 * 计算 SVG `<circle>` 环形图各分段 `strokeDasharray` 与 `strokeDashoffset` 参数。
 * 当全部输入值均为 0 时返回空数组，由调用方渲染占位底环，杜绝除以零异常。
 */
export interface DonutArcSegment {
  readonly key: string;
  readonly colorVar: string;
  readonly value: number;
  readonly dashArray: string;
  readonly dashOffset: number;
}

/**
 * 将正数值序列映射为周长 `circumference` 上的连续无重叠圆弧段。
 */
export function buildDonutSegments(
  items: readonly { readonly key: string; readonly value: number; readonly colorVar: string }[],
  circumference: number,
): readonly DonutArcSegment[] {
  const positive = items.filter((item) => Number.isFinite(item.value) && item.value > 0);
  const total = positive.reduce((acc, item) => acc + item.value, 0);
  if (total <= 0 || circumference <= 0) return [];

  let consumed = 0;
  return positive.map((item) => {
    const length = (item.value / total) * circumference;
    const gap = Math.max(0, circumference - length);
    const segment: DonutArcSegment = {
      key: item.key,
      colorVar: item.colorVar,
      value: item.value,
      dashArray: `${length.toFixed(2)} ${gap.toFixed(2)}`,
      dashOffset: -consumed,
    };
    consumed += length;
    return segment;
  });
}
