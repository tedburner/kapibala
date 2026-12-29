import { afterEach, expect, it, vi } from 'vitest';
import { observeRemoteSwarm } from '../src/swarm.js';

afterEach(() => {
  vi.useRealTimers();
});

it('旧端不轮询，重连后忽略旧订阅的迟到结果和同一运行的旧版本', async () => {
  vi.useFakeTimers();
  const update = vi.fn();
  const old = vi.fn(async () => ({ features: [] }));
  const close = observeRemoteSwarm(old, 'old', update);
  await vi.advanceTimersByTimeAsync(9000);
  close();
  expect(old).toHaveBeenCalledTimes(1);
  const run = {
    id: '12345678-1234-4234-8234-123456789abc',
    status: 'running',
    done: 0,
    total: 3,
    tokens: 0,
    revision: 2,
  };
  const caps = { features: ['swarm_read'] };
  let deliver!: (v: unknown) => void;
  const stop = observeRemoteSwarm(
    async (method) =>
      method === 'remote.capabilities'
        ? caps
        : new Promise((resolve) => {
            deliver = resolve;
          }),
    'lost',
    update,
  );
  await vi.advanceTimersByTimeAsync(0);
  stop();
  const request = vi
    .fn()
    .mockResolvedValueOnce(caps)
    .mockResolvedValueOnce({ run })
    .mockResolvedValueOnce({ run: { ...run, revision: 1 } })
    .mockResolvedValueOnce({ run: { ...run, revision: 3, done: 1 } });
  const dispose = observeRemoteSwarm(request, 'reconnected', update);
  deliver({ run: { ...run, revision: 7 } });
  await vi.advanceTimersByTimeAsync(4000);
  dispose();
  await vi.advanceTimersByTimeAsync(8000);
  expect(request).toHaveBeenCalledTimes(4);
  expect(request).toHaveBeenLastCalledWith('swarm.status', { subscriptionId: 'reconnected' });
  expect(update.mock.calls).toEqual([[run], [{ ...run, revision: 3, done: 1 }]]);
});

it('能力协商临时失败后按退避重试并恢复进度，断连或卸载时立即取消重试', async () => {
  vi.useFakeTimers();
  const run = {
    id: '22345678-1234-4234-8234-123456789abc',
    status: 'running',
    done: 1,
    total: 3,
    tokens: 100,
    revision: 1,
  };
  const update = vi.fn();
  const flaky = vi
    .fn()
    .mockRejectedValueOnce(new Error('ETIMEDOUT'))
    .mockRejectedValueOnce(new Error('ECONNRESET'))
    .mockResolvedValueOnce({ features: ['swarm_read'] })
    .mockResolvedValue({ run });
  const dispose = observeRemoteSwarm(flaky, 'sub-1', update);
  await vi.advanceTimersByTimeAsync(0);
  expect(update).toHaveBeenLastCalledWith(null);
  // 首次退避 2000ms 后仍失败，第二次退避 4000ms 后协商成功并拉取进度
  await vi.advanceTimersByTimeAsync(2000);
  await vi.advanceTimersByTimeAsync(4000);
  expect(update).toHaveBeenLastCalledWith(run);
  dispose();

  // 断连或卸载时取消尚未触发的退避定时器，且超过重试上限后停止
  const cancelled = vi.fn().mockRejectedValue(new Error('offline'));
  const stopEarly = observeRemoteSwarm(cancelled, 'sub-2', vi.fn());
  await vi.advanceTimersByTimeAsync(0);
  stopEarly();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(cancelled).toHaveBeenCalledTimes(1);

  const alwaysFail = vi.fn().mockRejectedValue(new Error('offline'));
  const stopCapped = observeRemoteSwarm(alwaysFail, 'sub-3', vi.fn());
  await vi.advanceTimersByTimeAsync(120_000);
  stopCapped();
  // 首次请求 + 最多 4 次退避重试 = 5 次
  expect(alwaysFail).toHaveBeenCalledTimes(5);
});
