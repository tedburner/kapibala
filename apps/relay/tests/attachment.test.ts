import { describe, expect, it } from 'vitest';
import {
  RELAY_ATTACHMENT_MAX_BYTES,
  type RelayAttachment,
  type RelayClientAttachment,
  type RelayHostAttachment,
  attachmentByteLength,
  decodeAttachment,
  encodeAttachment,
} from '../src/core/attachment.js';

const CHILD = '8f14e45f-ceea-467a-9b2c-3d4e5f607182';

describe('attachment 编解码', () => {
  it('主机 attachment 往返一致', () => {
    const value: RelayHostAttachment = { r: 'host', g: 7, e: 0 };
    const encoded = encodeAttachment(value);
    expect(decodeAttachment(encoded)).toEqual(value);
  });

  it('访问端 attachment 往返一致', () => {
    const value: RelayClientAttachment = {
      r: 'client',
      id: CHILD,
      p: 'pairing',
      e: 1_700_000_000_000,
      f: 1,
    };
    const encoded = encodeAttachment(value);
    expect(decodeAttachment(encoded)).toEqual(value);
  });

  it('编码结果远小于 512 字节预算', () => {
    const encoded = encodeAttachment({ r: 'client', id: CHILD, p: 'handshake', e: 1, f: 0 });
    expect(attachmentByteLength(encoded)).toBeLessThanOrEqual(RELAY_ATTACHMENT_MAX_BYTES);
    expect(attachmentByteLength(encoded)).toBeLessThan(160);
  });

  it('超预算时拒绝编码而不是截断', () => {
    const oversize = {
      r: 'client',
      id: 'x'.repeat(RELAY_ATTACHMENT_MAX_BYTES),
      p: 'handshake',
      e: 1,
      f: 0,
    } as RelayAttachment;
    expect(() => encodeAttachment(oversize)).toThrow(/512/);
  });
});

describe('attachment 非法输入', () => {
  it('非字符串一律视为不可恢复', () => {
    expect(decodeAttachment(null)).toBeNull();
    expect(decodeAttachment(undefined)).toBeNull();
    expect(decodeAttachment(42)).toBeNull();
    expect(decodeAttachment({ r: 'host', g: 1, e: 0 })).toBeNull();
  });

  it('非法 JSON 视为不可恢复', () => {
    expect(decodeAttachment('not-json')).toBeNull();
    expect(decodeAttachment('{"r":"host"')).toBeNull();
  });

  it('字段缺失、多余或取值越界都拒绝', () => {
    const invalid = [
      '{"r":"host","g":1}',
      '{"r":"host","g":-1,"e":0}',
      '{"r":"host","g":1,"e":0,"x":1}',
      '{"r":"client","id":"a","p":"unknown","e":0,"f":0}',
      '{"r":"client","id":"a","p":"handshake","e":0,"f":2}',
      '{"r":"client","id":"","p":"handshake","e":0,"f":0}',
      '{"r":"other","g":1,"e":0}',
      '{}',
    ];
    for (const raw of invalid) expect(decodeAttachment(raw)).toBeNull();
  });
});
