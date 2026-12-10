import type { WatchView } from '@kiturone/kapibala-host/internal';

/**
 * 按客户端已协商的 Wire v2 能力集合过滤并投影 `watch/list` 返回条目，
 * 确保未声明 `process-watch` 或 `ci-watch` 的旧客户端不会收到其校验器不认识的监视类型。
 */
export function projectWatchListItems(
  items: readonly WatchView[],
  negotiatedCapabilities: ReadonlySet<string>,
): Array<{
  watchId: string;
  kind: WatchView['kind'];
  target: string;
  state: WatchView['state'];
  armedAt: number;
  deadlineAt: number;
  closedAt: number | null;
  detail: string | null;
}> {
  const includeProcessExit =
    negotiatedCapabilities.has('process-watch') ||
    negotiatedCapabilities.has('hooks') ||
    negotiatedCapabilities.has('permission-rules');
  const includeCiWatch = negotiatedCapabilities.has('ci-watch');
  return items
    .filter(
      (item) =>
        (includeProcessExit || item.kind !== 'process_exit') &&
        (includeCiWatch || item.kind !== 'ci_status'),
    )
    .map((item) => ({
      watchId: item.watchId,
      kind: item.kind,
      target: item.target,
      state: item.state,
      armedAt: item.armedAt,
      deadlineAt: item.deadlineAt,
      closedAt: item.closedAt ?? null,
      detail: item.detail ?? null,
    }));
}
