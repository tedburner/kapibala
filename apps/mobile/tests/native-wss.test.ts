import { afterEach, expect, it, vi } from 'vitest';
import { openMobileWssSocket } from '../src/native-wss';

const native = vi.hoisted(() => ({
  open: vi.fn(),
  close: vi.fn(),
  remove: vi.fn(),
  addListener: vi.fn(
    (_name: string, _cb: (event: { id: string; kind: string; errorCode?: string }) => void) => ({
      remove: native.remove,
    }),
  ),
}));
vi.mock('expo', () => ({ requireOptionalNativeModule: () => native }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'socket-1' }));
vi.mock('@kiturone/kapibala-protocol', () => ({}));
vi.mock('@kiturone/kapibala-client', () => import('../../../packages/client/src/types.js'));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('原生握手长时间没有回调时取消连接，清理异常和迟到回调不影响下一次拨号', async () => {
  vi.useFakeTimers();
  native.close.mockImplementationOnce(() => {
    throw new Error('MODULE_GONE');
  });
  const pending = openMobileWssSocket('wss://relay.example.com', 3000);
  const rejected = expect(pending).rejects.toMatchObject({ code: 'dial_timeout' });
  await vi.advanceTimersByTimeAsync(3000);
  await rejected;
  expect(native.close).toHaveBeenCalledWith('socket-1');
  expect(native.remove).toHaveBeenCalledTimes(1);
  native.addListener.mock.calls[0]![1]({ id: 'socket-1', kind: 'open' });
  expect(vi.getTimerCount()).toBe(0);
});

it('原生 TLS 失败立即终止拨号且不被后续计时器改成网络超时', async () => {
  vi.useFakeTimers();
  const pending = openMobileWssSocket('wss://relay.example.com', 3000);
  native.addListener.mock.calls[0]![1]({ id: 'socket-1', kind: 'error', errorCode: 'tls_error' });
  await expect(pending).rejects.toMatchObject({ code: 'tls_error' });
  expect(vi.getTimerCount()).toBe(0);
});
