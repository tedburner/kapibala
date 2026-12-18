import { expect, it } from 'vitest';
import { DirectPeer } from '../src/shared/wire-peer.js';

it('数据无人接收时限制累计字节，控制通道仍能通行，消费后准确返还额度', async () => {
  const identity = { hostInstanceId: 'host', controlEpoch: 1 };
  const frames: string[] = [];
  const sender = new DirectPeer(
    identity,
    (frame) => frames.push(frame),
    () => {},
  );
  const receiver = new DirectPeer(
    identity,
    (frame) => void sender.receive(frame),
    () => {},
  );
  const text = 'a'.repeat(256 * 1024);
  for (let i = 0; i < 15; i++) await sender.send(text);
  await expect(sender.send(text)).rejects.toThrow('OUTPUT_CONGESTED');
  expect(sender.pendingBytes('data')).toBeGreaterThan(15 * 256 * 1024);
  await sender.send('cancel', 'control');
  await receiver.receive(frames.pop());
  expect(sender.pendingBytes('control')).toBe(0);
  for (const frame of frames) await receiver.receive(frame);
  expect(sender.pendingBytes('data')).toBe(0);
});
