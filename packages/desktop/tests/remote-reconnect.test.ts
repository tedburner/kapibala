import { expect, it, vi } from 'vitest';
import { reconnectBackoff } from '../src/renderer/remote/reconnect.js';

it('重复失效合并，短连接连续退避，稳定连接重置退避，手动重试取消定时器', () => {
  vi.useFakeTimers();
  try {
    // 抖动因子固定为 1（0.8 + 0.5 × 0.4），断言才能落在远程线路的名义延迟 1s → 30s 上。
    const backoff = reconnectBackoff(() => 0.5);
    const dial = vi.fn();
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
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
    vi.advanceTimersByTime(1_000);
    expect(dial).toHaveBeenCalledTimes(1);
    backoff.schedule(dial);
    backoff.cancel();
    vi.runAllTimers();
    expect(dial).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
