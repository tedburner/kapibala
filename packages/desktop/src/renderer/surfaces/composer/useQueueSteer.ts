/**
 * @fileoverview 生成中排队消息的中途纠偏（Steer）与拖拽重排纯逻辑。
 *
 * 设计约束：
 * - 仅原生会话支持在下一工具边界注入纠偏指令；外部代理若无中途注入原语则显式返回禁用原因，绝不静默丢弃；
 * - 重排函数纯不可变，越界索引安全原样返回。
 */

/** 运行时 Steer 能力判定结果。 */
export interface QueueSteerCapability {
  readonly supported: boolean;
  readonly reason?: string;
}

/**
 * 判断当前会话运行时是否支持生成中 Steer（中途纠偏）。
 */
export function resolveQueueSteerCapability(
  harnessKind: 'native' | 'external',
  isEn = false,
): QueueSteerCapability {
  if (harnessKind === 'native') {
    return { supported: true };
  }
  return {
    supported: false,
    reason: isEn
      ? 'External agent does not support mid-turn steering yet'
      : '当前外部代理暂不支持生成中途纠偏（将在本轮结束后发送）',
  };
}

/**
 * 不可变重排排队消息列表；索引越界或相等时原样返回。
 */
export function reorderQueuedItems<T>(
  items: readonly T[],
  fromIndex: number,
  toIndex: number,
): readonly T[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= items.length ||
    toIndex >= items.length
  ) {
    return items;
  }
  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) return items;
  next.splice(toIndex, 0, moved);
  return next;
}
