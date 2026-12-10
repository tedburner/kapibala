import type { WatchKind, WatchState, WatchStatus } from '../runtime/watch/types.js';

/** 当前实现支持的触发源集合；与 `WatchKind` 联合保持同步，未知类型按残缺数据处理。 */
export const WATCH_STATE_KINDS: readonly WatchKind[] = [
  'file_change',
  'port_ready',
  'process_exit',
  'ci_status',
];

const CI_WATCH_CONDITIONS = new Set(['checks_complete', 'checks_failed', 'pr_merged']);

/** 校验 `ci_status` 允许引用的凭据环境变量名白名单，防止模型借任意 env 名跨服务外泄凭据。 */
export function isAllowedCiWatchEnvName(name: string): boolean {
  return name === 'GITHUB_TOKEN' || name === 'GH_TOKEN' || /^GITHUB_PAT_[A-Z0-9_]+$/.test(name);
}

/** 监视生命周期全集；回放 `watch_state` 时用于校验状态字段。 */
const WATCH_STATE_STATUSES: readonly WatchStatus[] = [
  'armed',
  'fired',
  'timeout',
  'cancelled',
  'orphaned',
];

/**
 * 判断回读的 `watch_state` 载荷是否具备宿主恢复所需的完整形状。
 *
 * 保证：watchId / branchId / spec.target 为非空字符串，spec.kind 属于当前支持的
 * 触发源集合，deadlineAt / armedAt / lastSeenAt 与可选的 intervalMs / closedAt /
 * lastNotifiedAt 均为有限数值，state 属于生命周期全集。
 * 任一项不满足即视为残缺：宿主恢复路径会直接读取这些字段，放行会在会话启动时抛 TypeError。
 */
export function isWellFormedWatchState(value: unknown): value is WatchState {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as WatchState;
  const spec = candidate.spec;
  return (
    typeof candidate.watchId === 'string' &&
    candidate.watchId !== '' &&
    !!spec &&
    typeof spec === 'object' &&
    WATCH_STATE_KINDS.includes(spec.kind) &&
    typeof spec.target === 'string' &&
    spec.target !== '' &&
    Number.isFinite(spec.deadlineAt) &&
    (spec.intervalMs === undefined || Number.isFinite(spec.intervalMs)) &&
    (spec.condition === undefined || CI_WATCH_CONDITIONS.has(spec.condition)) &&
    (spec.envFrom === undefined ||
      (typeof spec.envFrom === 'string' && isAllowedCiWatchEnvName(spec.envFrom))) &&
    WATCH_STATE_STATUSES.includes(candidate.state) &&
    typeof candidate.branchId === 'string' &&
    candidate.branchId !== '' &&
    Number.isFinite(candidate.armedAt) &&
    Number.isFinite(candidate.lastSeenAt) &&
    (candidate.closedAt === undefined || Number.isFinite(candidate.closedAt)) &&
    (candidate.lastNotifiedAt === undefined || Number.isFinite(candidate.lastNotifiedAt))
  );
}

/** 生成残缺监视记录的单行诊断摘要；只暴露可定位的身份字段，不序列化整份载荷。 */
export function describeWatchRecord(value: unknown): string {
  if (!value || typeof value !== 'object') return '<non-object payload>';
  const candidate = value as Partial<WatchState>;
  const kind =
    candidate.spec && typeof candidate.spec === 'object'
      ? String((candidate.spec as { kind?: unknown }).kind)
      : '<missing>';
  const watchId = typeof candidate.watchId === 'string' ? candidate.watchId : '<missing>';
  return `watchId=${watchId}, kind=${kind}`;
}
