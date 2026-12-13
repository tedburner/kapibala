import { expect, it } from 'vitest';
import { closePayloadError, validControlHeader } from '../src/main/remote/websocket-control.js';

it.each([8, 9, 10])('控制帧 %i 必须完整且长度不超过 125 字节', (opcode) => {
  expect(validControlHeader(opcode, true, 0)).toBe(true);
  expect(validControlHeader(opcode, true, 125)).toBe(true);
  expect(validControlHeader(opcode, false, 0)).toBe(false);
  expect(validControlHeader(opcode, true, 126)).toBe(false);
  expect(validControlHeader(opcode, true, 127)).toBe(false);
});

it('关闭帧拒绝残缺或保留状态码和非法 UTF-8 原因', () => {
  expect(validControlHeader(11, true, 0)).toBe(false);
  expect(closePayloadError(Buffer.alloc(0))).toBeUndefined();
  expect(closePayloadError(Buffer.alloc(1))).toBe('PROTOCOL_ERROR');
  const status = Buffer.alloc(2);
  for (const code of [999, 1004, 1005, 1006, 1015, 2000, 5000]) {
    status.writeUInt16BE(code);
    expect(closePayloadError(status)).toBe('PROTOCOL_ERROR');
  }
  for (const code of [1000, 1014, 3000, 4999]) {
    status.writeUInt16BE(code);
    expect(closePayloadError(Buffer.concat([status, Buffer.from('结束')]))).toBeUndefined();
  }
  expect(closePayloadError(Buffer.concat([status, Buffer.from([0xff])]))).toBe('INVALID_UTF8');
});
