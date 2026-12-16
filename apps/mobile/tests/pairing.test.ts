import { describe, expect, it, vi } from 'vitest';

// 移动端依赖独立安装，根工作区的测试环境里没有真实的 protocol 包；这里只替换配对解析用到的两个纯函数。
vi.mock('@kiturone/kapibala-protocol/noise', () => ({
  deviceFingerprint: (key: Uint8Array) => `fp:${key.length}`,
}));
vi.mock('@kiturone/kapibala-protocol/remote', () => ({
  pairingAddress: (params: URLSearchParams) => {
    const direct = params.get('wss');
    if (direct) return direct;
    const host = params.get('host') ?? '';
    if (!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host))
      throw new Error('PAIRING_LINK_UNSUPPORTED_HOST');
    return `ws://${host}:${params.get('port')}/kapibala`;
  },
}));

const { base64UrlDecode, describePairingError, parsePairingLink } = await import('../src/pairing');

const KEY = 'A'.repeat(43);
const CODE = 'B'.repeat(43);
const DIRECT = `host=192.168.1.8&port=4100&key=${KEY}&code=${CODE}&name=Host`;

describe('移动端邀请链接解析', () => {
  it('纯 Relay 邀请（不带直连地址）抛出专用错误码，而不是误导性的地址错误', () => {
    expect(() =>
      parsePairingLink(`kapibala://pair?relay=relay.example&route=abc&key=${KEY}&code=${CODE}`),
    ).toThrow('PAIRING_LINK_RELAY_UNSUPPORTED');
    expect(() => parsePairingLink(`kapibala://pair?route=abc&key=${KEY}&code=${CODE}`)).toThrow(
      'PAIRING_LINK_RELAY_UNSUPPORTED',
    );
  });

  it('同时带直连地址与 relay / route 的邀请按直连解析，忽略 Relay 参数', () => {
    const target = parsePairingLink(`kapibala://pair?relay=relay.example&route=abc&${DIRECT}`);
    expect(target.url).toBe('ws://192.168.1.8:4100/kapibala');
    const tailnet = parsePairingLink(
      `kapibala://pair?wss=https://host.tailnet.ts.net/kapibala&relay=relay.example&route=abc&key=${KEY}&code=${CODE}`,
    );
    expect(tailnet.url).toBe('https://host.tailnet.ts.net/kapibala');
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

  it('配对错误码有可读说明，其它错误码保持原样', () => {
    expect(describePairingError('PAIRING_LINK_RELAY_UNSUPPORTED')).toContain('Relay');
    expect(describePairingError('PAIRING_LINK_INVALID')).toBeTruthy();
    expect(describePairingError('HOST_UNAVAILABLE')).toBeUndefined();
  });

  it('base64url 解码保持不变', () => {
    expect(base64UrlDecode(KEY).length).toBe(32);
    expect(base64UrlDecode(CODE).length).toBe(32);
  });
});
