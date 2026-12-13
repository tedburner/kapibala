import { expect, it, vi } from 'vitest';
import { reconnectBackoff } from '../src/renderer/remote/reconnect.js';

it('重复失效合并，短连接连续退避，稳定连接重置退避，手动重试取消定时器', () => {
  vi.useFakeTimers();
  try {
    const backoff = reconnectBackoff();
    const dial = vi.fn();
    for (const delay of [500, 1000, 2000, 4000, 8000, 15000, 15000]) {
      backoff.connected();
      backoff.schedule(dial);
      backoff.schedule(dial);
      vi.advanceTimersByTime(delay - 1);
      expect(dial).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(dial).toHaveBeenCalledTimes(1);
      dial.mockClear();
    }
    backoff.connected();
    vi.advanceTimersByTime(31_000);
    backoff.schedule(dial);
    vi.advanceTimersByTime(500);
    expect(dial).toHaveBeenCalledTimes(1);
    backoff.schedule(dial);
    backoff.cancel();
    vi.runAllTimers();
    expect(dial).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
