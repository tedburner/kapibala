import { RELAY_MAX_FRAME } from '@kiturone/kapibala-protocol/relay';
import { describe, expect, it } from 'vitest';
import {
  RELAY_CLOSE_POLICY,
  RELAY_CLOSE_TOO_LARGE,
  RELAY_CLOSE_UNSUPPORTED,
  readRelayFrame,
} from '../src/core/wire.js';

const CHILD = '0f8fad5b-d9cb-469f-a165-70867728950e';

describe('readRelayFrame', () => {
  it('接受合法转发帧', () => {
    const read = readRelayFrame(
      JSON.stringify({ t: 'data', childId: CHILD, d: 'h', payload: 'AA==' }),
    );
    expect(read.ok).toBe(true);
    if (!read.ok) throw new Error('应当解析成功');
    expect(read.frame).toMatchObject({ t: 'data', childId: CHILD, d: 'h' });
  });

  it('拒绝二进制帧', () => {
    const read = readRelayFrame(new ArrayBuffer(8));
    expect(read).toMatchObject({
      ok: false,
      closeCode: RELAY_CLOSE_UNSUPPORTED,
      label: 'TEXT_ONLY',
    });
  });

  it('拒绝超过 64 KiB 的帧', () => {
    const oversized = 'x'.repeat(RELAY_MAX_FRAME + 1);
    expect(readRelayFrame(oversized)).toMatchObject({
      ok: false,
      closeCode: RELAY_CLOSE_TOO_LARGE,
      label: 'FRAME_TOO_LARGE',
    });
  });

  it('拒绝非法 JSON 与未知帧类型', () => {
    expect(readRelayFrame('{')).toMatchObject({ ok: false, closeCode: RELAY_CLOSE_POLICY });
    expect(readRelayFrame(JSON.stringify({ t: 'unknown' }))).toMatchObject({
      ok: false,
      closeCode: RELAY_CLOSE_POLICY,
    });
  });

  it('拒绝多余字段与越界取值', () => {
    expect(readRelayFrame(JSON.stringify({ t: 'ping', at: 1, extra: true }))).toMatchObject({
      ok: false,
    });
    expect(
      readRelayFrame(JSON.stringify({ t: 'credit', childId: CHILD, bytes: -1, frames: 1 })),
    ).toMatchObject({
      ok: false,
    });
    expect(
      readRelayFrame(JSON.stringify({ t: 'close', childId: CHILD, reason: 'WHATEVER' })),
    ).toMatchObject({
      ok: false,
    });
  });
});
