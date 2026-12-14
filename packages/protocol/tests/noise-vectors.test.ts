import fs from 'node:fs';
import { x25519 } from '@noble/curves/ed25519.js';
import { expect, it } from 'vitest';
import { fromHex, toHex } from '../src/bytes.js';
import { type NkComplete, NkHandshake } from '../src/noise/handshake.js';

/** cacophony 向量文件的 NK 条目；字段名保持原样，便于与上游文件逐项核对。 */
interface HandshakeVector {
  protocol_name: string;
  init_prologue: string;
  init_ephemeral: string;
  init_remote_static: string;
  resp_prologue: string;
  resp_static: string;
  resp_ephemeral: string;
  handshake_hash: string;
  messages: readonly { payload: string; ciphertext: string }[];
}

const vector = JSON.parse(
  fs.readFileSync(new URL('./fixtures/noise-nk-cacophony.json', import.meta.url), 'utf8'),
) as HandshakeVector;

it('cacophony NK 向量：两条握手消息、握手哈希与随后的传输消息逐字节一致', () => {
  expect(vector.protocol_name).toBe('Noise_NK_25519_ChaChaPoly_SHA256');
  const init = new NkHandshake({
    role: 'initiator',
    remoteStatic: fromHex(vector.init_remote_static),
    ephemeralKey: fromHex(vector.init_ephemeral),
    prologue: fromHex(vector.init_prologue),
  });
  const resp = new NkHandshake({
    role: 'responder',
    staticKey: fromHex(vector.resp_static),
    ephemeralKey: fromHex(vector.resp_ephemeral),
    prologue: fromHex(vector.resp_prologue),
  });
  // 向量的前两条是握手消息，之后交替为「发起方 → 响应方」「响应方 → 发起方」的传输消息。
  const [first, second, ...transport] = vector.messages;
  const firstMessage = init.writeFirstMessage(fromHex(first!.payload));
  expect(toHex(firstMessage)).toBe(first!.ciphertext);
  resp.readFirstMessage(firstMessage);
  const { message: secondMessage, complete: responder } = resp.writeSecondMessage(
    fromHex(second!.payload),
  );
  expect(toHex(secondMessage)).toBe(second!.ciphertext);
  const { complete: initiator } = init.readSecondMessage(secondMessage);
  expect(toHex(initiator.handshakeHash)).toBe(vector.handshake_hash);
  expect(toHex(responder.handshakeHash)).toBe(vector.handshake_hash);

  let sender: NkComplete = initiator;
  let receiver: NkComplete = responder;
  for (const [index, entry] of transport.entries()) {
    const ciphertext = sender.send.encrypt(fromHex(entry.payload));
    expect(toHex(ciphertext), `transport message ${index}`).toBe(entry.ciphertext);
    expect(toHex(receiver.receive.decrypt(ciphertext) ?? new Uint8Array())).toBe(entry.payload);
    [sender, receiver] = [receiver, sender];
  }
});

it('错主机公钥、被改动的密文都会让握手失败并锁死实例', () => {
  const make = () => ({
    init: new NkHandshake({
      role: 'initiator' as const,
      remoteStatic: fromHex(vector.init_remote_static),
      ephemeralKey: fromHex(vector.init_ephemeral),
      prologue: fromHex(vector.init_prologue),
    }),
    resp: new NkHandshake({
      role: 'responder' as const,
      staticKey: fromHex(vector.resp_static),
      ephemeralKey: fromHex(vector.resp_ephemeral),
      prologue: fromHex(vector.resp_prologue),
    }),
  });
  // 访问端持有别的主机公钥：响应方用自己的静态私钥解不开第一条消息。
  const wrongHost = new NkHandshake({
    role: 'initiator',
    remoteStatic: x25519.getPublicKey(fromHex(vector.init_ephemeral)),
    ephemeralKey: fromHex(vector.init_ephemeral),
    prologue: fromHex(vector.init_prologue),
  });
  const { resp: firstResponder } = make();
  const wrongMessage = wrongHost.writeFirstMessage(new Uint8Array(0));
  expect(() => firstResponder.readFirstMessage(wrongMessage)).toThrow('NOISE_HANDSHAKE_FAILED');
  expect(() => firstResponder.readFirstMessage(wrongMessage)).toThrow('NOISE_HANDSHAKE_FAILED');

  // 密文被改动一位：解密失败后实例不可再使用。
  const { init, resp } = make();
  resp.readFirstMessage(init.writeFirstMessage(new Uint8Array(0)));
  const { message } = resp.writeSecondMessage(new Uint8Array(4));
  message[message.length - 1] = (message[message.length - 1] ?? 0) ^ 0x01;
  expect(() => init.readSecondMessage(message)).toThrow('NOISE_HANDSHAKE_FAILED');

  // 前言不一致同样失败：双方必须在同一个前言下握手。
  const other = new NkHandshake({
    role: 'initiator',
    remoteStatic: fromHex(vector.init_remote_static),
    ephemeralKey: fromHex(vector.init_ephemeral),
    prologue: new Uint8Array([1]),
  });
  const { resp: thirdResponder } = make();
  expect(() => thirdResponder.readFirstMessage(other.writeFirstMessage(new Uint8Array(0)))).toThrow(
    'NOISE_HANDSHAKE_FAILED',
  );
});
