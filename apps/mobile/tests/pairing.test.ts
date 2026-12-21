import { describe, expect, it, vi } from 'vitest';
import {
  fromBase64Url as realFromBase64Url,
  toBase64Url as realToBase64Url,
} from '../../../packages/protocol/src/bytes.js';
import { parsePairingRoutes as realParsePairingRoutes } from '../../../packages/protocol/src/remote/address.js';

// 移动端依赖独立安装，根工作区的测试环境里直接复用协议包纯函数实现。
vi.mock('@kiturone/kapibala-protocol', () => ({
  fromBase64Url: realFromBase64Url,
  toBase64Url: realToBase64Url,
}));
vi.mock('@kiturone/kapibala-protocol/noise', () => ({
  deviceFingerprint: (key: Uint8Array) => `fp:${key.length}`,
}));
vi.mock('@kiturone/kapibala-protocol/remote', () => ({
  parsePairingRoutes: realParsePairingRoutes,
}));

const { base64UrlDecode, describePairingError, parsePairingLink } = await import('../src/pairing');

const KEY = 'A'.repeat(43);
const CODE = `${'B'.repeat(42)}A`;
const DIRECT = `host=192.168.1.8&port=4100&key=${KEY}&code=${CODE}&name=Host`;

describe('移动端邀请链接解析（v2 三线路与 Relay 闭环）', () => {
  it('支持纯 Relay 邀请（含 v=2 与旧格式）', () => {
    const target = parsePairingLink(
      `kapibala://pair?v=2&relay=wss://relay.example.com&route=abcdef1234567890&key=${KEY}&code=${CODE}&name=RelayHost`,
    );
    expect(target.url).toBe('wss://relay.example.com');
    expect(target.routes.relay).toEqual({
      url: 'wss://relay.example.com',
      routeId: 'abcdef1234567890',
    });
    expect(target.name).toBe('RelayHost');
  });

  it('支持 v=2 三线路共存邀请，按 LAN > Tailscale > Relay 选取首选展示地址', () => {
    const target = parsePairingLink(
      `kapibala://pair?v=2&${DIRECT}&wss=wss://host.tailnet.ts.net/kapibala&relay=wss://relay.example.com&route=abcdef1234567890`,
    );
    expect(target.url).toBe('ws://192.168.1.8:4100/kapibala');
    expect(target.routes.lan).toBe('ws://192.168.1.8:4100/kapibala');
    expect(target.routes.tailscale).toBe('wss://host.tailnet.ts.net/kapibala');
    expect(target.routes.relay).toEqual({
      url: 'wss://relay.example.com',
      routeId: 'abcdef1234567890',
    });
  });

  it('公网主机地址仍报告为不受支持，直连私网地址可以解析', () => {
    expect(() =>
      parsePairingLink(`kapibala://pair?host=8.8.8.8&port=4100&key=${KEY}&code=${CODE}`),
    ).toThrow('PAIRING_LINK_UNSUPPORTED_HOST');
    const target = parsePairingLink(`kapibala://pair?${DIRECT}`);
    expect(target.url).toBe('ws://192.168.1.8:4100/kapibala');
    expect(target.name).toBe('Host');
    expect(target.fingerprint).toBe('fp:32');
  });

  it('拒绝未知版本与携带 Relay 注册密钥的邀请链接', () => {
    expect(() => parsePairingLink(`kapibala://pair?v=9&${DIRECT}`)).toThrow(
      'PAIRING_LINK_UNSUPPORTED_VERSION',
    );
    expect(() => parsePairingLink(`kapibala://pair?v=2&${DIRECT}&token=secret`)).toThrow(
      'PAIRING_LINK_INVALID',
    );
  });

  it('配对错误码有可读说明，其它错误码保持原样', () => {
    expect(describePairingError('PAIRING_LINK_UNSUPPORTED_VERSION')).toContain('版本');
    expect(describePairingError('PAIRING_LINK_INVALID')).toBeTruthy();
    expect(describePairingError('HOST_UNAVAILABLE')).toBeUndefined();
  });

  it('base64url 解码严格校验非零尾位防延展性', () => {
    expect(base64UrlDecode(KEY).length).toBe(32);
    expect(base64UrlDecode(CODE).length).toBe(32);
    expect(() => base64UrlDecode('B'.repeat(43))).toThrow('PAIRING_LINK_INVALID');
  });
});
