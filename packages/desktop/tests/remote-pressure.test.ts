import { RelaySendWindow } from '@kiturone/kapibala-protocol/relay';
import { expect, it, vi } from 'vitest';
import { createTimelineDelivery } from '../src/main/remote/authorized-peer.js';

it('真实 Relay 窗口暂停确认超过 1 MiB 后，健康订阅仍能接收并在停流时补齐最终水位', () => {
  const slow = new RelaySendWindow(() => {});
  const fast = new RelaySendWindow(() => {});
  const marks: number[] = [];
  const make = (win: RelaySendWindow) => {
    const emit = vi.fn((method: string, _id: unknown, _seq: unknown, data: unknown) => {
      if (method === 'timeline.resyncRequired')
        marks.push((data as { latestSeq: number }).latestSeq);
      expect(win.send(new Uint8Array(Buffer.byteLength(JSON.stringify(data))))).toBe(true);
    });
    const delivery = createTimelineDelivery({
      emit,
      bufferedBytes: () => win.bufferedBytes,
      canAccept: (n) => win.canAccept(n),
      onDrain: (fn) => win.onDrain(fn),
    });
    return { delivery, emit };
  };
  const a = make(slow);
  const b = make(fast);
  try {
    const text = 'x'.repeat(32768);
    for (let seq = 1; seq <= 64; seq++) {
      const frame = { sessionId: 's', epoch: 1, seq, prevSeq: seq - 1, items: [{ text }] };
      a.delivery.send('timeline.delta', 'slow', frame);
      b.delivery.send('timeline.delta', 'fast', frame);
      fast.ack(fast.inflightBytes, fast.inflightFrames);
    }
    expect(slow.bufferedBytes).toBeLessThanOrEqual(512 * 1024);
    expect(a.emit.mock.calls.length).toBeLessThan(32);
    expect(b.emit.mock.calls.length).toBe(64);
    for (let n = 0; n < 32 && slow.bufferedBytes; n++)
      slow.ack(slow.inflightBytes, slow.inflightFrames);
    expect(marks).toEqual([64]);
  } finally {
    a.delivery.close();
    b.delivery.close();
    slow.close();
    fast.close();
  }
});

it('线路拥塞时仅通知该订阅，停流后排空也追平最终水位', () => {
  const emit = vi.fn();
  let drain = () => {};
  let bytes = 600000;
  const delivery = createTimelineDelivery({
    emit,
    bufferedBytes: () => bytes,
    canAccept: () => !bytes,
    onDrain: (fn) => {
      drain = fn;
      return () => {};
    },
  });
  try {
    for (let seq = 1; seq <= 3; seq++)
      delivery.send('timeline.delta', 'sub', {
        sessionId: 's',
        epoch: 1,
        seq,
        prevSeq: seq - 1,
        items: [],
      });
    expect(emit).not.toHaveBeenCalled();
    bytes = 0;
    drain();
    drain();
    expect(emit).toHaveBeenCalledExactlyOnceWith('timeline.resyncRequired', 'sub', null, {
      sessionId: 's',
      epoch: 1,
      latestSeq: 3,
    });
  } finally {
    delivery.close();
  }
});
