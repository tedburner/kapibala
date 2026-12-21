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
const mod = vi.hoisted(() => ({ available: true }));
vi.mock('expo', () => ({ requireOptionalNativeModule: () => (mod.available ? native : null) }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'socket-1' }));
vi.mock('@kiturone/kapibala-protocol', () => ({}));
vi.mock('@kiturone/kapibala-client', () => import('../../../packages/client/src/types.js'));

afterEach(() => {
  mod.available = true;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('原生早到帧满时结算拨号并清理，不留下永久等待', async () => {
  const pending = openMobileWssSocket('wss://relay.example.com', 3000);
  const emit = native.addListener.mock.calls[0]![1];
  for (let n = 0; n < 65; n++) emit({ id: 'socket-1', kind: 'text' });
  const result = await Promise.race([
    pending.catch((e) => e.code),
    new Promise((r) => setTimeout(() => r('pending'), 20)),
  ]);
  expect(result).toBe('transport_closed');
  expect(native.close).toHaveBeenCalledOnce();
});
it('回退 WebSocket 的早到帧同样有界，溢出后通知已注册的关闭监听', async () => {
  mod.available = false;
  const close = vi.fn();
  let ws!: WebSocket;
  vi.stubGlobal(
    'WebSocket',
    class {
      close = close;
      constructor() {
        ws = this as unknown as WebSocket;
      }
    },
  );
  const promise = openMobileWssSocket('wss://relay.example.com', 3000);
  ws.onopen?.({} as Event);
  const socket = await promise;
  const listener = vi.fn();
  socket.onClose(listener);
  for (let n = 0; n < 65; n++) ws.onmessage?.({ data: 'a' } as MessageEvent);
  expect(listener).toHaveBeenCalledExactlyOnceWith('transport_closed');
  expect(close).toHaveBeenCalledOnce();
});
it.each(['error', 'close'])('原生连接建立后的 %s 事件只通知一次关闭', async (kind) => {
  const pending = openMobileWssSocket('wss://relay.example.com', 3000);
  const emit = native.addListener.mock.calls[0]![1];
  emit({ id: 'socket-1', kind: 'open' });
  const socket = await pending;
  const onClose = vi.fn();
  socket.onClose(onClose);
  emit({ id: 'socket-1', kind, errorCode: 'transport_closed' });
  emit({ id: 'socket-1', kind: 'close' });
  expect(onClose).toHaveBeenCalledExactlyOnceWith('transport_closed');
});

it('保留 Android 原生模块明确上报的主机离线分类', async () => {
  const pending = openMobileWssSocket('wss://relay.example.com', 3000);
  native.addListener.mock.calls[0]![1]({
    id: 'socket-1',
    kind: 'error',
    errorCode: 'host_offline',
  });
  await expect(pending).rejects.toMatchObject({ code: 'host_offline' });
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
