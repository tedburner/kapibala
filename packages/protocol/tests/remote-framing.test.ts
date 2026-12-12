import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { FrameAssembler, splitFrames } from '../src/remote/envelope.js';
import { REMOTE_ERROR_CODES } from '../src/remote/limits.js';
import { normalizeCode } from '../src/remote/peer.js';

it('二次转义与多字节分片遵守实际记录上限，并且重组无损', () => {
  for (const limit of [1024, 49152]) {
    const message = { text: '"\\中😀\ufeff'.repeat(20000) };
    const parts = splitFrames(message, randomUUID(), undefined, limit);
    const assembler = new FrameAssembler();
    let result: unknown;
    for (const part of parts) {
      expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThanOrEqual(limit);
      result = assembler.push(part);
    }
    expect(result).toEqual(message);
  }
  expect(() => splitFrames('😀', randomUUID(), 2)).toThrow('PAYLOAD_TOO_LARGE');
});

it('只有远程契约枚举里的错误能进入响应', () => {
  for (const code of REMOTE_ERROR_CODES) expect(normalizeCode(new Error(code))).toBe(code);
  expect(normalizeCode(new Error('INTERNAL_ERROR'))).toBe('HOST_UNAVAILABLE');
});
