import { deviceFingerprint } from '@kiturone/kapibala-protocol/noise';
import { describe, expect, it } from 'vitest';
import { buildPairingLink, parsePairingLink } from '../src/main/remote/pairing-link.js';

const key = new Uint8Array(32).fill(7);
const code = new Uint8Array(32).fill(9);

describe('配对链接', () => {
  it('生成与解析往返一致，地址固定拼接协议路径', () => {
    const link = buildPairingLink({
      host: '192.168.1.20',
      port: 47831,
      code,
      hostStaticKey: key,
      fingerprint: 'ABCD 1234',
      name: '书房 Mac',
    });
    const parsed = parsePairingLink(link);
    expect(parsed.url).toBe('ws://192.168.1.20:47831/kapibala');
    expect(parsed.code).toEqual(code);
    expect(parsed.hostStaticKey).toEqual(key);
    expect(parsed.name).toBe('书房 Mac');
    expect(parsed.fingerprint).toBe(deviceFingerprint(key));
  });

  it('忽略链接中伪造的 fp 参数，且拒绝重复的 key 或 code 参数', () => {
    const link = buildPairingLink({
      host: '192.168.1.20',
      port: 47831,
      code,
      hostStaticKey: key,
      fingerprint: 'FAKE 0000',
      name: 'host',
    });
    expect(parsePairingLink(link).fingerprint).toBe(deviceFingerprint(key));
    expect(() => parsePairingLink(`${link}&key=${Buffer.from(key).toString('base64url')}`)).toThrow(
      'PAIRING_LINK_INVALID',
    );
    expect(() =>
      parsePairingLink(`${link}&code=${Buffer.from(code).toString('base64url')}`),
    ).toThrow('PAIRING_LINK_INVALID');
  });

  it.each([
    '10.0.0.999',
    '10.000.0.1',
    '10.1',
    '192.168.example.invalid',
    '172.16.1.2/extra',
    '8.8.8.8',
    '127.0.0.1',
    'example.local',
    '::1',
    '172.32.0.1',
  ])('拒绝非私网 IPv4 地址：%s', (host) => {
    const link = buildPairingLink({
      host: '192.168.1.20',
      port: 47831,
      code,
      hostStaticKey: key,
      fingerprint: 'fp',
      name: 'host',
    }).replace('host=192.168.1.20', `host=${encodeURIComponent(host)}`);
    expect(() => parsePairingLink(link)).toThrow('PAIRING_LINK_UNSUPPORTED_HOST');
  });

  it('Tailscale 邀请仅携带指定 WSS 地址，不混用本机回环', () => {
    const tailnetUrl = 'wss://host.example.ts.net/kapibala';
    const link = buildPairingLink({
      host: '127.0.0.1',
      port: 47831,
      tailnetUrl,
      code,
      hostStaticKey: key,
      fingerprint: 'fp',
      name: 'host',
    });
    expect(link).not.toContain('127.0.0.1');
    expect(parsePairingLink(link).url).toBe(tailnetUrl);
  });

  it('缺少公钥或邀请码、长度不符都按链接无效处理', () => {
    const base = buildPairingLink({
      host: '10.0.0.2',
      port: 47831,
      code,
      hostStaticKey: key,
      fingerprint: 'fp',
      name: 'host',
    });
    const shortKey = base.replace(
      /key=[^&]+/,
      `key=${Buffer.from(new Uint8Array(16)).toString('base64url')}`,
    );
    expect(() => parsePairingLink(shortKey)).toThrow('PAIRING_LINK_INVALID');
    expect(() => parsePairingLink(base.replace(/&code=[^&]+/, ''))).toThrow('PAIRING_LINK_INVALID');
    expect(() => parsePairingLink('https://pair?host=10.0.0.2')).toThrow('PAIRING_LINK_INVALID');
    expect(() => parsePairingLink('')).toThrow('PAIRING_LINK_INVALID');
  });

  it('端口必须显式给出且落在合法范围', () => {
    const base = buildPairingLink({
      host: '10.0.0.2',
      port: 47831,
      code,
      hostStaticKey: key,
      fingerprint: 'fp',
      name: 'host',
    });
    expect(() => parsePairingLink(base.replace('port=47831', 'port=0'))).toThrow(
      'PAIRING_LINK_INVALID',
    );
    expect(() => parsePairingLink(base.replace('port=47831', 'port=70000'))).toThrow(
      'PAIRING_LINK_INVALID',
    );
  });

  it('主机名去换行并按上限截断', () => {
    const link = buildPairingLink({
      host: '10.0.0.2',
      port: 47831,
      code,
      hostStaticKey: key,
      fingerprint: 'fp',
      name: `${'主机'.repeat(80)}\nsecond`,
    });
    expect(parsePairingLink(link).name.length).toBeLessThanOrEqual(120);
    expect(parsePairingLink(link).name.includes('\n')).toBe(false);
  });
});

it('v2 多线路签发保留全部有效入口，拒绝在邀请中夹带令牌', () => {
  const link = buildPairingLink({
    host: '10.0.0.12',
    port: 47831,
    tailnetUrl: 'wss://host.example.ts.net/kapibala',
    relayUrl: 'wss://relay.example.com',
    relayRouteId: '1234567890abcdef',
    hostStaticKey: key,
    code,
    name: 'test',
    fingerprint: 'fp',
  });
  expect(parsePairingLink(link).routes).toMatchObject({
    lan: { url: 'ws://10.0.0.12:47831/kapibala' },
    tailscale: { url: 'wss://host.example.ts.net/kapibala' },
    relay: { routeId: '1234567890abcdef' },
  });
  expect(() => parsePairingLink(`${link}&token=invalid`)).toThrow('PAIRING_LINK_INVALID');
});
