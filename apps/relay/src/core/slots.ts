/**
 * 子连接槽位表。
 *
 * 前置约束：同一个 `childId` 在同一时刻只占一个阶段桶；阶段只由主机通过 `phase` 帧
 * 单向推进（handshake → pairing/authorized）。
 *
 * 失败边界：容量由协议 `RELAY_SLOTS` 固定，超额时函数返回失败而不是自行驱逐在线连接；
 * 调用方必须据此关闭那条新来的子连接，已在线的合法连接不受影响。
 *
 * 设计取舍：槽位表只记键集合，不缓存期限、连接对象和在途标记——这些放在 WebSocket
 * attachment 与内存计费表里。休眠唤醒后按 attachment 重建槽位，避免两套状态漂移。
 */
import { RELAY_SLOTS } from '@kiturone/kapibala-protocol/relay';

/** 子连接阶段；与协议 `RelayPhase` 的枚举取值一致。 */
export type RelaySlotPhase = 'handshake' | 'pairing' | 'authorized';

const PHASE_ORDER: readonly RelaySlotPhase[] = ['handshake', 'pairing', 'authorized'];

/** 槽位表：每个阶段一个键集合。 */
export interface SlotTable {
  readonly buckets: Record<RelaySlotPhase, Set<string>>;
}

/** 创建空槽位表。 */
export function createSlotTable(): SlotTable {
  return { buckets: { handshake: new Set(), pairing: new Set(), authorized: new Set() } };
}

/** 查询键所在阶段；不存在返回 null。 */
export function findSlot(table: SlotTable, key: string): RelaySlotPhase | null {
  for (const phase of PHASE_ORDER) {
    if (table.buckets[phase].has(key)) return phase;
  }
  return null;
}

/**
 * 占用某个阶段的一个槽位。
 *
 * 失败边界：键已存在（任意阶段）或目标阶段已满时返回 false，且不改变表。
 */
export function occupySlot(table: SlotTable, phase: RelaySlotPhase, key: string): boolean {
  if (findSlot(table, key) !== null) return false;
  const bucket = table.buckets[phase];
  if (bucket.size >= RELAY_SLOTS[phase]) return false;
  bucket.add(key);
  return true;
}

/**
 * 就地改键，占用数量不变。
 *
 * 用途：访问端在首帧声明自己的 `childId`，Worker 先用临时连接键占位，
 * 收到首帧后换成访问端给的键，这样不会因为换键而多占一个握手槽。
 * 失败边界：源键不存在、目标键已存在或键名相同时返回 false 且不改变表。
 */
export function renameSlot(table: SlotTable, from: string, to: string): boolean {
  if (from === to) return true;
  const phase = findSlot(table, from);
  if (phase === null) return false;
  if (findSlot(table, to) !== null) return false;
  table.buckets[phase].delete(from);
  table.buckets[phase].add(to);
  return true;
}

/** 阶段推进结果：`exhausted` 表示目标阶段已满，调用方必须关闭该子连接。 */
export type SlotMoveResult = 'moved' | 'exhausted' | 'missing';

/**
 * 把键推进到目标阶段。
 *
 * 失败边界：目标阶段满时返回 `exhausted` 并保持原状（原槽位仍被占用）；
 * 键不存在时返回 `missing`；目标阶段与当前阶段相同时视为成功。
 */
export function moveSlot(table: SlotTable, key: string, phase: RelaySlotPhase): SlotMoveResult {
  const current = findSlot(table, key);
  if (current === null) return 'missing';
  if (current === phase) return 'moved';
  if (table.buckets[phase].size >= RELAY_SLOTS[phase]) return 'exhausted';
  table.buckets[current].delete(key);
  table.buckets[phase].add(key);
  return 'moved';
}

/** 释放键占用；返回它原所在阶段，未占用时返回 null。 */
export function releaseSlot(table: SlotTable, key: string): RelaySlotPhase | null {
  const phase = findSlot(table, key);
  if (phase === null) return null;
  table.buckets[phase].delete(key);
  return phase;
}

/** 统计某阶段占用量。 */
export function slotCount(table: SlotTable, phase: RelaySlotPhase): number {
  return table.buckets[phase].size;
}

/** 列出全部已占用的键，用于主机离开时批量收尾。 */
export function slotKeys(table: SlotTable): string[] {
  return PHASE_ORDER.flatMap((phase) => [...table.buckets[phase]]);
}
