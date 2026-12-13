import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { decodeAuthorizationResult, decodeDeviceIntroduction } from '../src/noise/payloads.js';
import { FrameAssembler, splitFrames } from '../src/remote/envelope.js';
import { InboundQueue } from '../src/remote/inbound-queue.js';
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

it('空分片和过多分片立即失败，半条记录在校验失败后释放', () => {
  const assembler = new FrameAssembler();
  const first = { frameId: randomUUID(), index: 0, count: 2, totalBytes: 2, data: '[' };
  assembler.push(first);
  expect(() => assembler.push({ ...first, index: 1, data: '' })).toThrow();
  expect(() => assembler.push({ ...first, count: 100000, totalBytes: 100000 })).toThrow();
  expect(() => assembler.push({ ...first, count: 3 })).toThrow();
  expect(assembler.push({ ...first, count: 1, data: '[]' })).toEqual([]);
});

it('等待握手的队列同时限制帧数和字节，关闭后忽略迟到帧', async () => {
  for (const frame of [new Uint8Array(0), new Uint8Array(1024 * 1024)]) {
    let overflows = 0;
    const queue = new InboundQueue(() => overflows++);
    const count = frame.length ? 4 : 256;
    for (let i = 0; i < count; i++) queue.push(frame);
    expect(overflows).toBe(0);
    queue.push(frame);
    queue.push(frame);
    expect(overflows).toBe(1);
    await expect(queue.receive()).rejects.toThrow('PAYLOAD_TOO_LARGE');
  }
});
it('接收端拒绝超长设备名、超长配对标识和带正文的授权成功帧', () => {
  const name = new Uint8Array(2 + 65 + 32 + 32 + 64);
  name.set([1, 65]);
  const pending = new Uint8Array(3 + 65);
  pending.set([1, 2, 65]);
  expect(() => decodeDeviceIntroduction(name)).toThrow();
  expect(() => decodeAuthorizationResult(pending)).toThrow();
  expect(() => decodeAuthorizationResult(new Uint8Array([1, 1, 1, 1]))).toThrow();
});
