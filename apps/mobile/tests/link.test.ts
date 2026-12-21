import { expect, it, vi } from 'vitest';
import { HostLink } from '../src/link';

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-crypto', () => ({}));
vi.mock('../src/native-wss', () => ({}));
vi.mock('../src/android-lan', () => ({}));
vi.mock('../src/relay-transport', () => ({}));
vi.mock('@kiturone/kapibala-client', async () => ({
  ...(await import('../../../packages/client/src/router.js')),
  ...(await import('../../../packages/client/src/types.js')),
}));

function makeLink() {
  return new HostLink({
    url: 'ws://192.168.1.1:1234/kapibala',
    routes: { revision: 1, tailscale: { url: 'wss://test.ts.net/kapibala', updatedAt: 1 } },
    hostStaticKey: new Uint8Array(32),
    deviceSecretKey: new Uint8Array(32),
    deviceName: 'test',
    onPhase: vi.fn(),
    onEvent: vi.fn(),
  });
}

it('老宿主只回退一次不支持的附着选项，撤权失败禁止重试', async () => {
  const link = makeLink();
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error('INVALID_REQUEST'))
    .mockResolvedValue({ subscriptionId: 's' });
  Object.assign(link, { phase: 'connected', peer: { request } });
  await link.attachSession('w', 'c');
  await link.attachSession('w', 'c');
  expect(request.mock.calls.map((x) => x[1].withTimeline)).toEqual([true, undefined, undefined]);
  const revoked = makeLink();
  const reject = vi.fn().mockRejectedValue(new Error('FORBIDDEN'));
  Object.assign(revoked, { phase: 'connected', peer: { request: reject } });
  await expect(revoked.attachSession('w', 'c')).rejects.toThrow('FORBIDDEN');
  expect(reject).toHaveBeenCalledTimes(1);
});

it('候选连接只尝试优先级更高的线路', async () => {
  const link = makeLink();
  const openTarget = vi.fn().mockRejectedValue(new Error('unexpected dial'));
  Object.assign(link, { openTarget });
  await link.connect('tailscale');
  expect(openTarget).not.toHaveBeenCalled();
  expect(link.state.reason).toBe('NO_ROUTES');
});

it('有在途请求时禁止切回，回执失败后解除限制', async () => {
  const link = makeLink();
  let reject!: (error: Error) => void;
  const response = new Promise((_resolve, fail) => {
    reject = fail;
  });
  Object.assign(link, { phase: 'connected', peer: { request: () => response } });
  const sent = link.request('message.send', {});
  expect(link.canSwitchRoute).toBe(false);
  reject(new Error('OFFLINE'));
  await expect(sent).rejects.toThrow('OFFLINE');
  expect(link.canSwitchRoute).toBe(true);
});
