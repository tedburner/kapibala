import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { expect, it } from 'vitest';
import { fromHex, fromUtf8, toHex, utf8 } from '../src/bytes.js';
import { DEFAULT_HANDSHAKE_PROLOGUE, respondChannel } from '../src/noise/channel.js';
import { NkHandshake } from '../src/noise/handshake.js';
import {
  REMOTE_PROTOCOL_VERSION,
  decodeAuthorizationResult,
  decodeDeviceIntroduction,
  decodeLinkPreamble,
  encodeAuthorizationResult,
  encodeDeviceIntroduction,
  encodeLinkPreamble,
} from '../src/noise/payloads.js';
import { signDeviceProof, verifyDeviceProof } from '../src/noise/proof.js';
import { RecordReader, sealRecord } from '../src/noise/records.js';

const MAX_RECORD_PLAINTEXT = 48 * 1024;
const KEYS = {
  hostStatic: '4a4b4c4d4e4f505152535455565758595a5b5c5d5e5f60616263646566676869',
  hostEphemeral: '1112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30',
  clientEphemeral: '2122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f40',
  deviceSecretKey: '3132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f50',
} as const;

it('跨端轮廓向量 v2：握手、设备身份、授权与首尾两条数据记录确定性复现', () => {
  expect(REMOTE_PROTOCOL_VERSION).toBe(2);
  const prologue = DEFAULT_HANDSHAKE_PROLOGUE;
  const hostStatic = fromHex(KEYS.hostStatic);
  const preamble = encodeLinkPreamble({
    version: REMOTE_PROTOCOL_VERSION,
    maxRecordPlaintext: MAX_RECORD_PLAINTEXT,
  });
  const client = new NkHandshake({
    role: 'initiator',
    remoteStatic: x25519.getPublicKey(hostStatic),
    ephemeralKey: fromHex(KEYS.clientEphemeral),
    prologue,
  });
  const host = new NkHandshake({
    role: 'responder',
    staticKey: hostStatic,
    ephemeralKey: fromHex(KEYS.hostEphemeral),
    prologue,
  });

  const clientHello = client.writeFirstMessage(preamble);
  expect(decodeLinkPreamble(host.readFirstMessage(clientHello))).toEqual({
    version: 2,
    maxRecordPlaintext: MAX_RECORD_PLAINTEXT,
  });
  const { message: serverWelcome, complete: hostSide } = host.writeSecondMessage(preamble);
  const { complete: clientSide } = client.readSecondMessage(serverWelcome);
  expect(toHex(clientSide.handshakeHash)).toBe(toHex(hostSide.handshakeHash));

  const hostReader = new RecordReader(hostSide.receive);
  const deviceSecretKey = fromHex(KEYS.deviceSecretKey);
  const devicePublicKey = ed25519.getPublicKey(deviceSecretKey);
  const proof = signDeviceProof(deviceSecretKey, clientSide.handshakeHash);
  const introduction = encodeDeviceIntroduction({
    deviceName: '轮廓向量设备',
    invitationCode: new Uint8Array(32),
    devicePublicKey,
    proof,
  });
  const sealedIntro = sealRecord(clientSide.send, introduction, MAX_RECORD_PLAINTEXT);
  const device = decodeDeviceIntroduction(hostReader.push(sealedIntro)[0] as Uint8Array);
  expect(toHex(device.devicePublicKey)).toBe(toHex(devicePublicKey));
  expect(verifyDeviceProof(device.devicePublicKey, device.proof, hostSide.handshakeHash)).toBe(
    true,
  );

  const clientReader = new RecordReader(clientSide.receive);
  const sealedAuth = sealRecord(
    hostSide.send,
    encodeAuthorizationResult({ status: 'authorized' }),
    MAX_RECORD_PLAINTEXT,
  );
  expect(decodeAuthorizationResult(clientReader.push(sealedAuth)[0] as Uint8Array)).toEqual({
    status: 'authorized',
  });

  const hostMsg = sealRecord(hostSide.send, utf8('hello, device'), MAX_RECORD_PLAINTEXT);
  const clientMsg = sealRecord(clientSide.send, utf8('你好，主机'), MAX_RECORD_PLAINTEXT);
  expect(fromUtf8(clientReader.push(hostMsg)[0] as Uint8Array)).toBe('hello, device');
  expect(fromUtf8(hostReader.push(clientMsg)[0] as Uint8Array)).toBe('你好，主机');
});

it('旧版 v1 链路前言在握手期直接返回 PROTOCOL_VERSION_MISMATCH', () => {
  const v1Preamble = encodeLinkPreamble({ version: 1, maxRecordPlaintext: MAX_RECORD_PLAINTEXT });
  expect(() => decodeLinkPreamble(v1Preamble)).toThrow('PROTOCOL_VERSION_MISMATCH');
});

it('旧端在断开前收到可解密的本端版本，且不会进入设备授权', async () => {
  const staticKey = fromHex(KEYS.hostStatic);
  const client = new NkHandshake({
    role: 'initiator',
    remoteStatic: x25519.getPublicKey(staticKey),
    ephemeralKey: fromHex(KEYS.clientEphemeral),
    prologue: DEFAULT_HANDSHAKE_PROLOGUE,
  });
  const first = client.writeFirstMessage(
    encodeLinkPreamble({ version: 1, maxRecordPlaintext: MAX_RECORD_PLAINTEXT }),
  );
  const replies: Uint8Array[] = [];
  await expect(
    respondChannel(
      { send: (bytes) => replies.push(bytes), receive: async () => first },
      {
        staticKey,
        authorize() {
          throw new Error('unexpected authorization');
        },
      },
    ),
  ).rejects.toThrow('PROTOCOL_VERSION_MISMATCH');
  expect(replies).toHaveLength(1);
  expect(decodeLinkPreamble(client.readSecondMessage(replies[0]!).payload).version).toBe(2);
});
