import { afterEach, expect, it, vi } from 'vitest';
import { type ManagedTurn, superviseTurns } from '../src/host/external/drivers/lifecycle.js';
import type { NdjsonChannel } from '../src/host/external/ndjson-channel.js';
import type { ExternalProcessSupervisor } from '../src/host/external/process.js';

afterEach(() => {
  vi.useRealTimers();
});

function harness() {
  vi.useFakeTimers();
  let active: ManagedTurn | undefined;
  let closing = false;
  const resolve = vi.fn();
  const reject = vi.fn();
  const close = vi.fn(async () => {});
  const hasApproval = vi.fn(() => false);
  const lifecycle = superviseTurns({
    name: 'test',
    proc: {
      waitForClose: () => new Promise(() => {}),
      close,
    } as unknown as ExternalProcessSupervisor,
    channel: { close: vi.fn() } as unknown as NdjsonChannel,
    onEvent: vi.fn(),
    hasApproval,
    clearApprovals: vi.fn(),
    current: () => active,
    clear: () => {
      active = undefined;
    },
    closing: () => closing,
    markClosing: () => {
      closing = true;
    },
  });
  const start = (ms: number) => {
    active = lifecycle.start(ms, undefined, async () => {}, resolve, reject);
    return active;
  };
  return { start, lifecycle, close, resolve, reject, hasApproval };
}

it('等待审批时暂停超时计时，恢复后无进展只拒绝一次', async () => {
  const h = harness();
  h.hasApproval.mockReturnValue(true);
  h.start(100);
  await vi.advanceTimersByTimeAsync(600);
  expect(h.close).not.toHaveBeenCalled();
  h.hasApproval.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(300);
  expect(h.close).toHaveBeenCalledTimes(1);
  expect(h.reject).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: 'EXTERNAL_TIMEOUT' }),
  );
  expect(h.resolve).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('迟到的旧取消不能终止新轮次，重复取消共用一个宽限期', async () => {
  const h = harness();
  const old = h.start(60000);
  h.lifecycle.cancelAfterGrace(old);
  const next = h.start(60000);
  await vi.advanceTimersByTimeAsync(5100);
  expect(h.close).not.toHaveBeenCalled();
  old.cleanup();
  h.lifecycle.cancelAfterGrace(next);
  h.lifecycle.cancelAfterGrace(next);
  await vi.advanceTimersByTimeAsync(5100);
  expect(h.close).toHaveBeenCalledTimes(1);
  expect(h.resolve).toHaveBeenCalledExactlyOnceWith({
    stopReason: 'cancelled',
    processTerminated: true,
  });
  expect(h.reject).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
