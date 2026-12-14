import { describe, expect, it } from 'vitest';
import { isPrivateIpv4, isRemoteUrl, pairingAddress } from '../src/remote/address.js';

describe('配对与重连地址边界', () => {
  it.each(['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1'])('私网字面量 %s', (host) => {
    expect(isPrivateIpv4(host)).toBe(true);
    expect(isRemoteUrl(pairingAddress(new URLSearchParams({ host, port: '47831' })))).toBe(true);
  });
  it.each([
    '192.168.example.invalid',
    '10.00.1.1',
    '10.2',
    '172.16.0.256',
    '127.0.0.1',
    '172.32.0.1',
    '192.168.0.1:80',
    '10.0.0.1 ',
  ])('拒绝非规范私网地址 %s', (host) => {
    expect(isPrivateIpv4(host)).toBe(false);
    expect(isRemoteUrl(`ws://${host}:443/kapibala`)).toBe(false);
  });
  it('WSS 入口只允许规范的 tailnet 名称、有效端口及固定路径', () => {
    const wss = 'wss://host-1.test.ts.net:8443/kapibala';
    expect(pairingAddress(new URLSearchParams({ wss }))).toBe(wss);
    expect(() => pairingAddress(new URLSearchParams({ wss, host: '10.0.0.1' }))).toThrow();
    for (const url of [
      `${wss}?secret=1`,
      wss.replace('8443', '99999'),
      wss.replace('wss', 'ws'),
      wss.replace('host-1', 'user@host'),
      wss.replace('ts.net', 'ts.net.example.invalid'),
    ]) {
      expect(isRemoteUrl(url)).toBe(false);
    }
  });
});
