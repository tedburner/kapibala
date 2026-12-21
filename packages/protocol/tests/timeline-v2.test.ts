import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSIONS,
  fromBase64,
  fromBase64Url,
  toBase64,
  toBase64Url,
  utf8,
} from '../src/index.js';
import { RelaySendWindow } from '../src/relay/index.js';
import {
  HostRoutesSnapshot,
  REMOTE_CAPABILITIES,
  REMOTE_CONTRACT_VERSION,
  REMOTE_EVENTS,
  REMOTE_METHODS,
  TimelineDeltaEvent,
  TimelineFetchResult,
  TimelineResumeResult,
  TimelineResyncRequiredEvent,
  TimelineSubscribeParams,
  formatPairingLinkV2,
  isRelayUrl,
  parsePairingRoutes,
} from '../src/remote/index.js';

describe('v2 远程协议与 Timeline 契约', () => {
  it('协议版本号与能力声明一致升级至 v2 且事件名不含下划线', () => {
    expect(PROTOCOL_VERSIONS.remote).toBe(2);
    expect(REMOTE_CONTRACT_VERSION).toBe(2);
    expect(REMOTE_CAPABILITIES.version).toBe(2);
    expect(REMOTE_CAPABILITIES.features).toContain('timeline');

    const methodRegex = /^[a-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/;
    for (const name of Object.values(REMOTE_EVENTS)) {
      expect(name).toMatch(methodRegex);
    }
    for (const name of Object.values(REMOTE_METHODS)) {
      expect(name).toMatch(methodRegex);
    }
  });

  it('v2 三线路邀请与旧邀请解析校验', () => {
    const link = formatPairingLinkV2({
      routes: {
        lan: 'ws://192.168.1.25:4312/kapibala',
        tailscale: 'wss://devbox.tailnet.ts.net/kapibala',
        relay: {
          url: 'https://relay.example.com/',
          routeId: 'abcdef1234567890',
        },
      },
      keyBase64Url: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      codeBase64Url: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      name: 'Mac Studio',
    });

    const parsed = parsePairingRoutes(new URL(link).searchParams);
    expect(parsed).toEqual({
      lan: 'ws://192.168.1.25:4312/kapibala',
      tailscale: 'wss://devbox.tailnet.ts.net/kapibala',
      relay: {
        url: 'wss://relay.example.com',
        routeId: 'abcdef1234567890',
      },
    });

    // 仅 Relay 的 v2 邀请
    const relayOnly = parsePairingRoutes(
      new URL('kapibala://pair?v=2&relay=wss://relay.example.com&route=abcdef1234567890')
        .searchParams,
    );
    expect(relayOnly.relay).toEqual({
      url: 'wss://relay.example.com',
      routeId: 'abcdef1234567890',
    });

    // 拒绝未知版本、重复字段、不完整组和携带 token
    expect(() =>
      parsePairingRoutes(new URL('kapibala://pair?v=3&host=10.0.0.1&port=4000').searchParams),
    ).toThrow('PAIRING_LINK_UNSUPPORTED_VERSION');
    expect(() =>
      parsePairingRoutes(
        new URL('kapibala://pair?v=2&host=10.0.0.1&port=4000&token=secret').searchParams,
      ),
    ).toThrow('PAIRING_LINK_INVALID');
    expect(() =>
      parsePairingRoutes(new URL('kapibala://pair?v=2&host=10.0.0.1').searchParams),
    ).toThrow('PAIRING_LINK_INVALID');
  });

  it('Timeline 订阅、增量、追页与路由快照 Schema 校验通过', () => {
    expect(TimelineSubscribeParams.parse({ sessionId: 'sess-1', mode: 'readonly' })).toEqual({
      sessionId: 'sess-1',
      mode: 'readonly',
    });

    expect(
      TimelineDeltaEvent.parse({
        sessionId: 'sess-1',
        epoch: 1,
        prevSeq: 40,
        seq: 43,
        items: [
          {
            sessionId: 'sess-1',
            epoch: 1,
            seq: 43,
            itemIndex: 0,
            turnId: 'turn-1',
            kind: 'assistant_delta',
            messageId: 'msg-1',
            blockId: 'blk-1',
            text: 'hello',
            createdAt: 1000,
          },
        ],
      }).seq,
    ).toBe(43);

    expect(
      TimelineResyncRequiredEvent.parse({ sessionId: 'sess-1', epoch: 1, latestSeq: 50 }).latestSeq,
    ).toBe(50);

    expect(
      TimelineFetchResult.parse({
        mode: 'delta',
        epoch: 1,
        projectionId: 'proj-1',
        headSeq: 50,
        prevSeq: 43,
        throughSeq: 50,
        items: [],
        hasMore: false,
      }).mode,
    ).toBe('delta');

    expect(TimelineResumeResult.parse({ status: 'live', headSeq: 50 }).status).toBe('live');

    expect(
      HostRoutesSnapshot.parse({
        revision: 3,
        lan: { url: 'ws://10.0.0.8:4500/kapibala', updatedAt: 1000 },
        tailscale: { url: 'wss://mac.tail1.ts.net/kapibala', updatedAt: 1000 },
      }).revision,
    ).toBe(3);
  });

  it('纯字节 Base64/Base64URL 与 RelaySendWindow 水位排空一致', () => {
    const sample = utf8('Kapibala v0.1.13 纯字节编解码测试🚀');
    expect(fromBase64(toBase64(sample))).toEqual(sample);
    expect(fromBase64Url(toBase64Url(sample))).toEqual(sample);

    const sent: string[] = [];
    let drained = 0;
    const win = new RelaySendWindow((payload) => sent.push(payload));
    win.onDrain(() => {
      drained += 1;
    });
    const chunk = new Uint8Array(60 * 1024).fill(7);
    expect(win.canAccept(chunk.length)).toBe(true);
    expect(win.send(chunk)).toBe(true);
    expect(sent.length).toBe(2);
    expect(win.bufferedBytes).toBeGreaterThan(0);

    const ackedBytes = sent.reduce((sum, p) => sum + p.length, 0);
    win.ack(ackedBytes, sent.length);
    expect(win.bufferedBytes).toBe(0);
    expect(drained).toBe(1);
  });

  it('严格校验 Base64/Base64URL 填充与尾位零值，并拒绝 *.localhost 作为 Relay 地址', () => {
    expect(() => fromBase64Url('AAAA==')).toThrow('INVALID_BASE64');
    expect(() => fromBase64('====')).toThrow('INVALID_BASE64');
    expect(() => fromBase64('AA=')).toThrow('INVALID_BASE64');
    // 1 字节的 Base64URL 末字符低 4 bit 必须为 0（'AB' 低 4 bit 非 0）
    expect(() => fromBase64Url('AB')).toThrow('INVALID_BASE64');
    expect(isRelayUrl('wss://relay.localhost')).toBe(false);
    expect(isRelayUrl('wss://a.b.localhost')).toBe(false);
    expect(isRelayUrl('wss://relay.example.com')).toBe(true);
  });
});
