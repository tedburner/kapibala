import {
  RELAY_ACK_BYTES,
  RELAY_ACK_DELAY_MS,
  RELAY_ACK_FRAMES,
  RELAY_MAX_PENDING_BYTES,
  RELAY_MAX_PENDING_FRAMES,
} from '@kiturone/kapibala-protocol/relay';
import { describe, expect, it } from 'vitest';
import {
  applyAck,
  collectDueAcks,
  createCreditLedger,
  dropChild,
  hasInflight,
  nextAckDeadline,
  noteSend,
  pendingOf,
} from '../src/core/credit.js';

const CHILD = '0d6f2a4e-6b1f-4c58-9d3a-0c1f9b2a7e11';
const T0 = 1_000;

describe('未确认额度累计', () => {
  it('登记成功后才计入欠账', () => {
    const ledger = createCreditLedger();
    expect(noteSend(ledger, CHILD, 'h', 10, T0)).toBe('ok');
    expect(pendingOf(ledger, CHILD, 'h')).toEqual({ bytes: 10, frames: 1 });
    expect(hasInflight(ledger, CHILD)).toBe(true);
  });

  it('帧数上限触发背压且不改变计数', () => {
    const ledger = createCreditLedger();
    for (let index = 0; index < RELAY_MAX_PENDING_FRAMES; index += 1) {
      expect(noteSend(ledger, CHILD, 'h', 1, T0)).toBe('ok');
    }
    expect(noteSend(ledger, CHILD, 'h', 1, T0)).toBe('backpressure');
    expect(pendingOf(ledger, CHILD, 'h')).toEqual({
      bytes: RELAY_MAX_PENDING_FRAMES,
      frames: RELAY_MAX_PENDING_FRAMES,
    });
  });

  it('字节上限触发背压', () => {
    const ledger = createCreditLedger();
    const perFrame = 64 * 1024;
    const framesToLimit = RELAY_MAX_PENDING_BYTES / perFrame;
    for (let index = 0; index < framesToLimit; index += 1) {
      expect(noteSend(ledger, CHILD, 'c', perFrame, T0)).toBe('ok');
    }
    expect(pendingOf(ledger, CHILD, 'c')).toEqual({
      bytes: RELAY_MAX_PENDING_BYTES,
      frames: framesToLimit,
    });
    expect(noteSend(ledger, CHILD, 'c', perFrame, T0)).toBe('backpressure');
  });

  it('方向独立计费', () => {
    const ledger = createCreditLedger();
    noteSend(ledger, CHILD, 'h', 5, T0);
    expect(pendingOf(ledger, CHILD, 'c')).toEqual({ bytes: 0, frames: 0 });
    expect(hasInflight(ledger, CHILD)).toBe(true);
  });
});

describe('确认释放额度', () => {
  it('确认后额度归零并清除在途标记', () => {
    const ledger = createCreditLedger();
    noteSend(ledger, CHILD, 'h', 30, T0);
    applyAck(ledger, CHILD, 'h', 30, 1);
    expect(pendingOf(ledger, CHILD, 'h')).toEqual({ bytes: 0, frames: 0 });
    expect(hasInflight(ledger, CHILD)).toBe(false);
  });

  it('超额确认按欠账夹紧', () => {
    const ledger = createCreditLedger();
    noteSend(ledger, CHILD, 'h', 30, T0);
    applyAck(ledger, CHILD, 'h', 10_000, 100);
    expect(pendingOf(ledger, CHILD, 'h')).toEqual({ bytes: 0, frames: 0 });
    expect(noteSend(ledger, CHILD, 'h', 1, T0)).toBe('ok');
  });

  it('对不存在的子连接确认是空操作', () => {
    const ledger = createCreditLedger();
    applyAck(ledger, 'missing', 'h', 10, 1);
    expect(hasInflight(ledger, 'missing')).toBe(false);
  });
});

describe('批量确认阈值', () => {
  it('累计 8 帧立即确认', () => {
    const ledger = createCreditLedger();
    for (let index = 0; index < RELAY_ACK_FRAMES - 1; index += 1) {
      noteSend(ledger, CHILD, 'c', 1, T0);
    }
    expect(collectDueAcks(ledger, T0, ['c'])).toEqual([]);
    noteSend(ledger, CHILD, 'c', 1, T0);
    const grants = collectDueAcks(ledger, T0, ['c']);
    expect(grants).toEqual([
      { childId: CHILD, direction: 'c', bytes: RELAY_ACK_FRAMES, frames: RELAY_ACK_FRAMES },
    ]);
    expect(collectDueAcks(ledger, T0, ['c'])).toEqual([]);
  });

  it('累计 128 KiB 立即确认', () => {
    const ledger = createCreditLedger();
    noteSend(ledger, CHILD, 'c', RELAY_ACK_BYTES / 2, T0);
    expect(collectDueAcks(ledger, T0, ['c'])).toEqual([]);
    noteSend(ledger, CHILD, 'c', RELAY_ACK_BYTES / 2, T0);
    const grants = collectDueAcks(ledger, T0, ['c']);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ bytes: RELAY_ACK_BYTES, frames: 2 });
    expect(pendingOf(ledger, CHILD, 'c')).toEqual({ bytes: 0, frames: 0 });
  });

  it('低流量尾部等待 100 毫秒后确认', () => {
    const ledger = createCreditLedger();
    noteSend(ledger, CHILD, 'c', 4, T0);
    expect(collectDueAcks(ledger, T0 + RELAY_ACK_DELAY_MS - 1, ['c'])).toEqual([]);
    expect(nextAckDeadline(ledger, ['c'])).toBe(T0 + RELAY_ACK_DELAY_MS);
    const grants = collectDueAcks(ledger, T0 + RELAY_ACK_DELAY_MS, ['c']);
    expect(grants).toEqual([{ childId: CHILD, direction: 'c', bytes: 4, frames: 1 }]);
    expect(nextAckDeadline(ledger, ['c'])).toBeNull();
  });

  it('只对指定方向代发确认', () => {
    const ledger = createCreditLedger();
    for (let index = 0; index < RELAY_ACK_FRAMES; index += 1) noteSend(ledger, CHILD, 'h', 1, T0);
    expect(collectDueAcks(ledger, T0, ['c'])).toEqual([]);
    expect(nextAckDeadline(ledger, ['c'])).toBeNull();
    expect(collectDueAcks(ledger, T0, ['h'])).toHaveLength(1);
  });

  it('显式确认过的帧不会被再次代发', () => {
    const ledger = createCreditLedger();
    for (let index = 0; index < RELAY_ACK_FRAMES; index += 1) noteSend(ledger, CHILD, 'c', 1, T0);
    applyAck(ledger, CHILD, 'c', RELAY_ACK_FRAMES, RELAY_ACK_FRAMES);
    expect(collectDueAcks(ledger, T0 + RELAY_ACK_DELAY_MS, ['c'])).toEqual([]);
  });
});

describe('生命周期', () => {
  it('丢弃子连接后不再有欠账', () => {
    const ledger = createCreditLedger();
    noteSend(ledger, CHILD, 'h', 10, T0);
    dropChild(ledger, CHILD);
    expect(hasInflight(ledger, CHILD)).toBe(false);
    expect(pendingOf(ledger, CHILD, 'h')).toEqual({ bytes: 0, frames: 0 });
  });
});
