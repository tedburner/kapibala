import type { DesktopQuotaGroup } from '../../../shared/contracts.js';

/**
 * 优先展示当前模型适用的组。余额取所有适用且启用窗口的最小已知值，未知模型仅使用账号级窗口。
 */
export function getQuotaForModel(
  groups: readonly DesktopQuotaGroup[],
  modelNames: readonly string[],
) {
  const aliases = modelNames.map((name) => name.trim().toLowerCase().split('/').at(-1) ?? '');
  const modelGroups = groups.filter(
    (group) =>
      group.scope !== 'account' &&
      group.modelPrefixes?.some((prefix) =>
        aliases.some((name) =>
          group.scope === 'model'
            ? name === prefix.toLowerCase()
            : name.startsWith(prefix.toLowerCase()),
        ),
      ),
  );
  const applicable = [...modelGroups, ...groups.filter((group) => group.scope === 'account')];
  const activeIds = new Set(applicable.map((group) => group.id));
  const known = applicable.flatMap((group) =>
    group.windows.flatMap((window) =>
      window.state === 'available' && window.remainingPercent !== undefined
        ? [window.remainingPercent]
        : [],
    ),
  );
  return {
    groups: [...applicable, ...groups.filter((group) => !activeIds.has(group.id))],
    activeIds,
    remainingPercent: known.length ? Math.min(...known) : undefined,
  };
}
