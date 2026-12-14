/**
 * 重新生成跨端轮廓向量 tests/fixtures/channel-profile-v1.json。
 * 前置约束：全部密钥与随机种子固定，输出与平台无关；改动任何握手载荷布局后都要重新生成并同步到其它端。
 * 用法：在仓库根目录执行 `pnpm exec tsx packages/protocol/scripts/generate-channel-vector.mts`。
 */
import { writeFileSync } from 'node:fs';
import { x25519 } from '@noble/curves/ed25519.js';
import { toHex, utf8 } from '../src/bytes.ts';
import { DEFAULT_HANDSHAKE_PROLOGUE } from '../src/noise/channel.ts';
import { NkHandshake } from '../src/noise/handshake.ts';
import {
  encodeAuthorizationResult,
  encodeDeviceIntroduction,
  encodeLinkPreamble,
} from '../src/noise/payloads.ts';
import { generateDeviceKey, signDeviceProof } from '../src/noise/proof.ts';
import { sealRecord } from '../src/noise/records.ts';
import { DeterministicRandom } from '../src/random.ts';

const seed = (label: string) => new DeterministicRandom(utf8(label)).bytes(32);
const keys = {
  hostStatic: seed('vector-host-static'),
  hostEphemeral: seed('vector-host-ephemeral'),
  clientEphemeral: seed('vector-client-ephemeral'),
};
const maxRecordPlaintext = 48 * 1024;
const preamble = encodeLinkPreamble({ version: 1, maxRecordPlaintext });
const client = new NkHandshake({
  role: 'initiator',
  remoteStatic: x25519.getPublicKey(keys.hostStatic),
  ephemeralKey: keys.clientEphemeral,
  prologue: DEFAULT_HANDSHAKE_PROLOGUE,
});
const host = new NkHandshake({
  role: 'responder',
  staticKey: keys.hostStatic,
  ephemeralKey: keys.hostEphemeral,
  prologue: DEFAULT_HANDSHAKE_PROLOGUE,
});
const clientHello = client.writeFirstMessage(preamble);
host.readFirstMessage(clientHello);
const { message: serverWelcome, complete: hostSide } = host.writeSecondMessage(preamble);
const { complete: clientSide } = client.readSecondMessage(serverWelcome);
const device = generateDeviceKey(new DeterministicRandom(utf8('vector-device-ed25519')));
const introduction = encodeDeviceIntroduction({
  deviceName: '轮廓向量设备',
  invitationCode: new Uint8Array(32),
  devicePublicKey: device.publicKey,
  proof: signDeviceProof(device.secretKey, clientSide.handshakeHash),
});
const output = {
  profile: 'kapibala-remote-channel-v1',
  protocolName: 'Noise_NK_25519_ChaChaPoly_SHA256',
  prologue: toHex(DEFAULT_HANDSHAKE_PROLOGUE),
  keys: Object.fromEntries(Object.entries(keys).map(([name, value]) => [name, toHex(value)])),
  deviceSecretKey: toHex(device.secretKey),
  devicePublicKey: toHex(device.publicKey),
  frames: {
    clientHello: toHex(clientHello),
    serverWelcome: toHex(serverWelcome),
    handshakeHash: toHex(clientSide.handshakeHash),
    clientIntroduction: toHex(sealRecord(clientSide.send, introduction, maxRecordPlaintext)),
    authorization: toHex(
      sealRecord(
        hostSide.send,
        encodeAuthorizationResult({ status: 'authorized' }),
        maxRecordPlaintext,
      ),
    ),
    clientData: toHex(sealRecord(clientSide.send, utf8('你好，主机'), maxRecordPlaintext)),
    hostData: toHex(sealRecord(hostSide.send, utf8('hello, device'), maxRecordPlaintext)),
  },
};
writeFileSync(
  new URL('../tests/fixtures/channel-profile-v1.json', import.meta.url),
  `${JSON.stringify(output, null, 2)}\n`,
);
console.log('channel-profile-v1.json written');
