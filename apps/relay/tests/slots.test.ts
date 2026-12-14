import { RELAY_SLOTS } from '@kiturone/kapibala-protocol/relay';
import { describe, expect, it } from 'vitest';
import {
  createSlotTable,
  findSlot,
  moveSlot,
  occupySlot,
  releaseSlot,
  renameSlot,
  slotCount,
  slotKeys,
} from '../src/core/slots.js';

describe('槽位分配', () => {
  it('握手槽上限为 2', () => {
    const table = createSlotTable();
    expect(occupySlot(table, 'handshake', 'a')).toBe(true);
    expect(occupySlot(table, 'handshake', 'b')).toBe(true);
    expect(occupySlot(table, 'handshake', 'c')).toBe(false);
    expect(slotCount(table, 'handshake')).toBe(RELAY_SLOTS.handshake);
    expect(findSlot(table, 'c')).toBeNull();
  });

  it('同一键不能重复占用', () => {
    const table = createSlotTable();
    expect(occupySlot(table, 'handshake', 'a')).toBe(true);
    expect(occupySlot(table, 'authorized', 'a')).toBe(false);
    expect(slotCount(table, 'authorized')).toBe(0);
  });

  it('待确认槽上限为 1', () => {
    const table = createSlotTable();
    expect(occupySlot(table, 'pairing', 'a')).toBe(true);
    expect(occupySlot(table, 'pairing', 'b')).toBe(false);
    expect(slotCount(table, 'pairing')).toBe(1);
  });

  it('已认证槽上限为 8', () => {
    const table = createSlotTable();
    for (let index = 0; index < RELAY_SLOTS.authorized; index += 1) {
      expect(occupySlot(table, 'authorized', `child-${index}`)).toBe(true);
    }
    expect(occupySlot(table, 'authorized', 'overflow')).toBe(false);
    expect(slotCount(table, 'authorized')).toBe(8);
  });
});

describe('槽位推进与释放', () => {
  it('推进后原阶段空出容量', () => {
    const table = createSlotTable();
    occupySlot(table, 'handshake', 'a');
    expect(moveSlot(table, 'a', 'authorized')).toBe('moved');
    expect(findSlot(table, 'a')).toBe('authorized');
    expect(slotCount(table, 'handshake')).toBe(0);
    expect(occupySlot(table, 'handshake', 'b')).toBe(true);
  });

  it('目标阶段满时保留原占用', () => {
    const table = createSlotTable();
    occupySlot(table, 'pairing', 'busy');
    occupySlot(table, 'handshake', 'a');
    expect(moveSlot(table, 'a', 'pairing')).toBe('exhausted');
    expect(findSlot(table, 'a')).toBe('handshake');
    expect(slotCount(table, 'pairing')).toBe(1);
  });

  it('未知键推进返回 missing，同阶段推进视为成功', () => {
    const table = createSlotTable();
    expect(moveSlot(table, 'ghost', 'authorized')).toBe('missing');
    occupySlot(table, 'handshake', 'a');
    expect(moveSlot(table, 'a', 'handshake')).toBe('moved');
    expect(slotCount(table, 'handshake')).toBe(1);
  });

  it('释放返回原阶段并可再次占用', () => {
    const table = createSlotTable();
    occupySlot(table, 'authorized', 'a');
    expect(releaseSlot(table, 'a')).toBe('authorized');
    expect(releaseSlot(table, 'a')).toBeNull();
    expect(occupySlot(table, 'handshake', 'a')).toBe(true);
  });

  it('就地改键不改变占用数量', () => {
    const table = createSlotTable();
    occupySlot(table, 'handshake', 'temp');
    expect(renameSlot(table, 'temp', 'child')).toBe(true);
    expect(findSlot(table, 'temp')).toBeNull();
    expect(findSlot(table, 'child')).toBe('handshake');
    expect(slotCount(table, 'handshake')).toBe(1);
  });

  it('改键失败时不改变表', () => {
    const table = createSlotTable();
    occupySlot(table, 'handshake', 'temp');
    occupySlot(table, 'handshake', 'other');
    expect(renameSlot(table, 'temp', 'other')).toBe(false);
    expect(renameSlot(table, 'missing', 'fresh')).toBe(false);
    expect(findSlot(table, 'temp')).toBe('handshake');
    expect(findSlot(table, 'other')).toBe('handshake');
  });

  it('列出全部占用键', () => {
    const table = createSlotTable();
    occupySlot(table, 'handshake', 'a');
    occupySlot(table, 'pairing', 'b');
    occupySlot(table, 'authorized', 'c');
    expect(slotKeys(table).sort()).toEqual(['a', 'b', 'c']);
  });
});
