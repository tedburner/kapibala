import { x25519 } from '@noble/curves/ed25519.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { expect, it } from 'vitest';
import { fromUtf8, toHex, utf8 } from '../src/bytes.js';
import {
  type ByteStream,
  DEFAULT_HANDSHAKE_PROLOGUE,
  initiateChannel,
  readAuthorizationResult,
  respondChannel,
  sealAuthorizationResult,
} from '../src/noise/channel.js';
import { NkHandshake } from '../src/noise/handshake.js';
import {
  REMOTE_PROTOCOL_VERSION,
  decodeAuthorizationResult,
  encodeDeviceIntroduction,
  encodeLinkPreamble,
} from '../src/noise/payloads.js';
import { KEY_LENGTH } from '../src/noise/primitives.js';
import {
  deviceFingerprint,
  generateDeviceKey,
  signDeviceProof,
  verifyDeviceProof,
} from '../src/noise/proof.js';
import {
  MAX_RECORD_PLAINTEXT,
  RecordReader,
  openRecord,
  sealRecord,
} from '../src/noise/records.js';
import { TransportCipher } from '../src/noise/transport.js';
import { DeterministicRandom } from '../src/random.js';

/** 每次调用都得到同一段字节序列的随机源；两端用同名种子即可拿到同一把密钥。 */
const random = (seed: string) => new DeterministicRandom(utf8(seed));

/** 把两条按序投递的内存队列接成全双工字节流；帧保持完整与有序。 */
function link(): [ByteStream, ByteStream] {
  const endpoint = () => {
    const inbox: Uint8Array[] = [];
    const waiters: ((frame: Uint8Array) => void)[] = [];
    return {
      deliver(frame: Uint8Array) {
        const waiter = waiters.shift();
        if (waiter) waiter(frame);
        else inbox.push(frame);
      },
      stream(peer: { deliver(frame: Uint8Array): void }): ByteStream {
        return {
          send: (frame) => peer.deliver(frame),
          receive: () =>
            inbox.length > 0
              ? Promise.resolve(inbox.shift() as Uint8Array)
              : new Promise<Uint8Array>((resolve) => waiters.push(resolve)),
        };
      },
    };
  };
  const client = endpoint();
  const server = endpoint();
  return [client.stream(server), server.stream(client)];
}

const HOST_STATIC = random('host-static').bytes(KEY_LENGTH);
const HOST_STATIC_PUBLIC = x25519.getPublicKey(HOST_STATIC);
const clientOptions = (deviceSecretKey: Uint8Array, seed: string) => ({
  hostStaticKey: HOST_STATIC_PUBLIC,
  deviceSecretKey,
  deviceName: '测试手机',
  random: random(`client-${seed}`),
});
type Authorize = Parameters<typeof respondChannel>[1]['authorize'];
const serverOptions = (authorize: Authorize, seed = 'server') => ({
  staticKey: HOST_STATIC,
  random: random(seed),
  authorize,
});

it('握手、设备证明与授权结果在两端一致，之后的记录双向可解', async () => {
  const [client, server] = link();
  const device = generateDeviceKey(random('device'));
  const responder = respondChannel(
    server,
    serverOptions((introduction, channel) => {
      expect(toHex(introduction.devicePublicKey)).toBe(toHex(device.publicKey));
      expect(introduction.deviceName).toBe('测试手机');
      expect(channel.hostStaticKey).toEqual(HOST_STATIC_PUBLIC);
      return { status: 'authorized' };
    }),
  );
  const initiator = initiateChannel(client, clientOptions(device.secretKey, 'a'));
  const [fromServer, fromClient] = await Promise.all([responder, initiator]);
  expect(fromServer.authorization).toEqual({ status: 'authorized' });
  expect(fromClient.authorization).toEqual({ status: 'authorized' });
  expect(toHex(fromServer.channel.handshakeHash)).toBe(toHex(fromClient.channel.handshakeHash));
  expect(fromClient.devicePublicKey).toEqual(device.publicKey);

  server.send(sealRecord(fromServer.channel.send, utf8('hello from host')));
  const clientReader = new RecordReader(fromClient.channel.receive);
  expect(fromUtf8(clientReader.push(await client.receive())[0] as Uint8Array)).toBe(
    'hello from host',
  );
  client.send(sealRecord(fromClient.channel.send, utf8('hello from device')));
  const serverReader = new RecordReader(fromServer.channel.receive);
  expect(fromUtf8(serverReader.push(await server.receive())[0] as Uint8Array)).toBe(
    'hello from device',
  );
});

it('证明无效时主机回 DEVICE_PROOF_INVALID 且不进入裁决；裁决抛错按 AUTHORIZATION_FAILED 处理', async () => {
  // 手工走一遍访问端：Noise 握手照常，但提交一份与设备公钥不匹配的证明。
  const [client, server] = link();
  let decided = 0;
  const responder = respondChannel(
    server,
    serverOptions(() => {
      decided++;
      return { status: 'authorized' };
    }, 'host'),
  );
  const handshake = new NkHandshake({
    role: 'initiator',
    remoteStatic: HOST_STATIC_PUBLIC,
    ephemeralKey: random('rogue').bytes(KEY_LENGTH),
    prologue: DEFAULT_HANDSHAKE_PROLOGUE,
  });
  client.send(
    handshake.writeFirstMessage(
      encodeLinkPreamble({
        version: REMOTE_PROTOCOL_VERSION,
        maxRecordPlaintext: MAX_RECORD_PLAINTEXT,
      }),
    ),
  );
  const { payload, complete } = handshake.readSecondMessage(await client.receive());
  expect(payload).toHaveLength(8);
  const device = generateDeviceKey(random('rogue-device'));
  const forged = signDeviceProof(
    generateDeviceKey(random('other')).secretKey,
    complete.handshakeHash,
  );
  client.send(
    sealRecord(
      complete.send,
      encodeDeviceIntroduction({
        deviceName: '冒名',
        invitationCode: new Uint8Array(32),
        devicePublicKey: device.publicKey,
        proof: forged,
      }),
    ),
  );
  const result = await responder;
  expect(result.authorization).toEqual({ status: 'rejected', reasonCode: 'DEVICE_PROOF_INVALID' });
  expect(decided).toBe(0);
  // 访问端这一侧读到的是同一条拒绝结果，随后通道被端点关闭。
  const reply = new RecordReader(complete.receive);
  expect(decodeAuthorizationResult(reply.push(await client.receive())[0] as Uint8Array)).toEqual({
    status: 'rejected',
    reasonCode: 'DEVICE_PROOF_INVALID',
  });

  const [client2, server2] = link();
  const responder2 = respondChannel(
    server2,
    serverOptions(() => {
      throw new Error('boom');
    }, 'host-2'),
  );
  const initiator2 = initiateChannel(client2, clientOptions(device.secretKey, 'b'));
  const [, fromClient2] = await Promise.all([responder2, initiator2]);
  expect(fromClient2.authorization).toEqual({
    status: 'rejected',
    reasonCode: 'AUTHORIZATION_FAILED',
  });
});

it('待确认后的最终结果经同一条通道送达', async () => {
  const [client, server] = link();
  const device = generateDeviceKey(random('device'));
  const responder = respondChannel(
    server,
    serverOptions(() => ({ status: 'pairing_pending', pairingId: 'pair-1' }), 'host-3'),
  );
  const initiator = initiateChannel(client, clientOptions(device.secretKey, 'c'));
  const [fromServer, fromClient] = await Promise.all([responder, initiator]);
  expect(fromClient.authorization).toEqual({ status: 'pairing_pending', pairingId: 'pair-1' });
  server.send(sealAuthorizationResult(fromServer.channel, { status: 'authorized' }));
  expect(await readAuthorizationResult(fromClient.channel, client)).toEqual({
    status: 'authorized',
  });
});

it('证明与这一次握手绑定：换公钥、换握手哈希、换角色都不能通过', () => {
  const device = generateDeviceKey(random('device'));
  const other = generateDeviceKey(random('other'));
  const handshakeHash = random('hash').bytes(KEY_LENGTH);
  const proof = signDeviceProof(device.secretKey, handshakeHash);
  expect(verifyDeviceProof(device.publicKey, proof, handshakeHash)).toBe(true);
  expect(verifyDeviceProof(other.publicKey, proof, handshakeHash)).toBe(false);
  // 旧证明放进新握手：握手哈希不同，立即失效。
  expect(verifyDeviceProof(device.publicKey, proof, random('other-hash').bytes(KEY_LENGTH))).toBe(
    false,
  );
  expect(verifyDeviceProof(device.publicKey, proof, handshakeHash, 'responder')).toBe(false);
  const tampered = proof.slice();
  tampered[0] = (tampered[0] ?? 0) ^ 0x01;
  expect(verifyDeviceProof(device.publicKey, tampered, handshakeHash)).toBe(false);
  expect(verifyDeviceProof(device.publicKey.slice(0, 31), proof, handshakeHash)).toBe(false);
  expect(() => signDeviceProof(new Uint8Array(8), handshakeHash)).toThrow('NOISE_INVALID_KEY');
});

it('分帧器按任意切分还原记录；超限长度在读到正文前即被拒绝，认证失败即锁死', () => {
  const key = random('record').bytes(KEY_LENGTH);
  const sender = new TransportCipher(key);
  const receiver = new RecordReader(new TransportCipher(key));
  expect(() => sealRecord(sender, new Uint8Array(MAX_RECORD_PLAINTEXT + 1))).toThrow(
    'RECORD_TOO_LARGE',
  );
  const frame = sealRecord(sender, utf8('forty bytes ...................'));
  const output = [
    ...receiver.push(frame.subarray(0, 3)),
    ...receiver.push(frame.subarray(3, 9)),
    ...receiver.push(frame.subarray(9)),
  ];
  expect(output).toHaveLength(1);
  expect(fromUtf8(output[0] as Uint8Array)).toBe('forty bytes ...................');
  const forged = new Uint8Array(4);
  new DataView(forged.buffer).setUint32(0, 0xffffffff, false);
  expect(() => new RecordReader(new TransportCipher(key)).push(forged)).toThrow('RECORD_TOO_LARGE');
  // 第二条记录被改动：解密失败后读写器不再可用。
  const second = sealRecord(sender, utf8('second'));
  second[second.length - 1] = (second[second.length - 1] ?? 0) ^ 0x01;
  expect(() => receiver.push(second)).toThrow('RECORD_AUTH_FAILED');
  expect(() => receiver.push(sealRecord(sender, utf8('third')))).toThrow('RECORD_AUTH_FAILED');
  expect(new TransportCipher(key).decrypt(new Uint8Array(20))).toBeNull();
  expect(() => openRecord(new TransportCipher(key), new Uint8Array(5))).toThrow(
    'RECORD_AUTH_FAILED',
  );
});

it('设备指纹稳定、可读且不含原始公钥；设备密钥可直接用于 Ed25519 校验', () => {
  const device = generateDeviceKey(random('fingerprint'));
  const fingerprint = deviceFingerprint(device.publicKey);
  expect(fingerprint).toMatch(/^([0-9A-F]{4} ){7}[0-9A-F]{4}$/);
  expect(fingerprint).toBe(deviceFingerprint(device.publicKey));
  expect(fingerprint.toLowerCase().replaceAll(' ', '')).not.toBe(toHex(device.publicKey));
  expect(
    ed25519.verify(ed25519.sign(utf8('m'), device.secretKey), utf8('m'), device.publicKey),
  ).toBe(true);
  expect(() => deviceFingerprint(new Uint8Array(3))).toThrow('NOISE_INVALID_KEY');
});
