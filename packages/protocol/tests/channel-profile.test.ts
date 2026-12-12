import fs from 'node:fs';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { expect, it } from 'vitest';
import { fromHex, fromUtf8, toHex } from '../src/bytes.js';
import { DEFAULT_HANDSHAKE_PROLOGUE } from '../src/noise/channel.js';
import { NkHandshake } from '../src/noise/handshake.js';
import {
  decodeAuthorizationResult,
  decodeDeviceIntroduction,
  decodeLinkPreamble,
  encodeDeviceIntroduction,
  encodeLinkPreamble,
} from '../src/noise/payloads.js';
import { signDeviceProof, verifyDeviceProof } from '../src/noise/proof.js';
import { RecordReader, sealRecord } from '../src/noise/records.js';

/**
 * 跨端轮廓向量：桌面、移动端与 Workers 用同一组固定密钥，必须逐字节复现这里的每一帧。
 * 设计取舍：向量只依赖原始密钥与本文件，不依赖任何一端的随机数实现，所以各平台可以独立对照。
 */
interface ProfileVector {
  readonly profile: string;
  readonly protocolName: string;
  readonly prologue: string;
  readonly keys: Readonly<Record<'hostStatic' | 'hostEphemeral' | 'clientEphemeral', string>>;
  readonly deviceSecretKey: string;
  readonly devicePublicKey: string;
  readonly frames: Readonly<
    Record<
      | 'clientHello'
      | 'serverWelcome'
      | 'handshakeHash'
      | 'clientIntroduction'
      | 'authorization'
      | 'clientData'
      | 'hostData',
      string
    >
  >;
}

const vector = JSON.parse(
  fs.readFileSync(new URL('./fixtures/channel-profile-v1.json', import.meta.url), 'utf8'),
) as ProfileVector;
const MAX_RECORD_PLAINTEXT = 48 * 1024;

it('跨端轮廓向量：握手、设备身份、授权与首尾两条数据记录逐字节复现', () => {
  expect(vector.profile).toBe('kapibala-remote-channel-v1');
  expect(vector.protocolName).toBe('Noise_NK_25519_ChaChaPoly_SHA256');
  const prologue = fromHex(vector.prologue);
  const hostStatic = fromHex(vector.keys.hostStatic);
  const preamble = encodeLinkPreamble({ version: 1, maxRecordPlaintext: MAX_RECORD_PLAINTEXT });
  const client = new NkHandshake({
    role: 'initiator',
    remoteStatic: x25519.getPublicKey(hostStatic),
    ephemeralKey: fromHex(vector.keys.clientEphemeral),
    prologue,
  });
  const host = new NkHandshake({
    role: 'responder',
    staticKey: hostStatic,
    ephemeralKey: fromHex(vector.keys.hostEphemeral),
    prologue,
  });
  expect(prologue).toEqual(DEFAULT_HANDSHAKE_PROLOGUE);

  const clientHello = client.writeFirstMessage(preamble);
  expect(toHex(clientHello)).toBe(vector.frames.clientHello);
  expect(decodeLinkPreamble(host.readFirstMessage(clientHello))).toEqual({
    version: 1,
    maxRecordPlaintext: MAX_RECORD_PLAINTEXT,
  });
  const { message: serverWelcome, complete: hostSide } = host.writeSecondMessage(preamble);
  expect(toHex(serverWelcome)).toBe(vector.frames.serverWelcome);
  const { complete: clientSide } = client.readSecondMessage(serverWelcome);
  expect(toHex(clientSide.handshakeHash)).toBe(vector.frames.handshakeHash);
  expect(toHex(hostSide.handshakeHash)).toBe(vector.frames.handshakeHash);

  // 设备身份记录：证明由设备私钥对这一次握手哈希签名，主机端解密后可验证。
  const hostReader = new RecordReader(hostSide.receive);
  const deviceSecretKey = fromHex(vector.deviceSecretKey);
  const devicePublicKey = ed25519.getPublicKey(deviceSecretKey);
  const proof = signDeviceProof(deviceSecretKey, clientSide.handshakeHash);
  expect(toHex(devicePublicKey)).toBe(vector.devicePublicKey);
  const introduction = encodeDeviceIntroduction({
    deviceName: '轮廓向量设备',
    invitationCode: new Uint8Array(32),
    devicePublicKey,
    proof,
  });
  expect(toHex(sealRecord(clientSide.send, introduction, MAX_RECORD_PLAINTEXT))).toBe(
    vector.frames.clientIntroduction,
  );
  const device = decodeDeviceIntroduction(
    hostReader.push(fromHex(vector.frames.clientIntroduction))[0] as Uint8Array,
  );
  expect(toHex(device.devicePublicKey)).toBe(vector.devicePublicKey);
  expect(toHex(device.proof)).toBe(toHex(proof));
  expect(verifyDeviceProof(device.devicePublicKey, device.proof, hostSide.handshakeHash)).toBe(
    true,
  );

  // 授权结果与两条数据记录：发送方的每一帧都能被对端按序解开。
  const clientReader = new RecordReader(clientSide.receive);
  expect(
    decodeAuthorizationResult(
      clientReader.push(fromHex(vector.frames.authorization))[0] as Uint8Array,
    ),
  ).toEqual({ status: 'authorized' });
  expect(fromUtf8(clientReader.push(fromHex(vector.frames.hostData))[0] as Uint8Array)).toBe(
    'hello, device',
  );
  expect(fromUtf8(hostReader.push(fromHex(vector.frames.clientData))[0] as Uint8Array)).toBe(
    '你好，主机',
  );
});
