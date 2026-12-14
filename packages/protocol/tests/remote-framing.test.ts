import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  RecordParser,
  type SecureChannel,
  decodeAuthorizationResult,
  decodeDeviceIntroduction,
} from '../src/noise/index.js';
import { TransportCipher } from '../src/noise/transport.js';
import { FrameAssembler, splitFrames } from '../src/remote/envelope.js';
import { InboundQueue } from '../src/remote/inbound-queue.js';
import { REMOTE_ERROR_CODES } from '../src/remote/limits.js';
import { RemotePeer, type RemoteWire, normalizeCode } from '../src/remote/peer.js';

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

function createPeerPair(dropToServer = { drop: false }) {
  const k1 = new Uint8Array(randomBytes(32));
  const k2 = new Uint8Array(randomBytes(32));
  const hash = new Uint8Array(randomBytes(32));
  const hostKey = new Uint8Array(randomBytes(32));
  const clientChannel: SecureChannel = {
    send: new TransportCipher(k1),
    receive: new TransportCipher(k2),
    handshakeHash: hash,
    hostStaticKey: hostKey,
    maxRecordPlaintext: 48 * 1024,
  };
  const serverChannel: SecureChannel = {
    send: new TransportCipher(k2),
    receive: new TransportCipher(k1),
    handshakeHash: hash,
    hostStaticKey: hostKey,
    maxRecordPlaintext: 48 * 1024,
  };
  let clientDeliver: ((record: Uint8Array) => void) | undefined;
  let serverDeliver: ((record: Uint8Array) => void) | undefined;
  const clientParser = new RecordParser();
  const serverParser = new RecordParser();
  const clientWire: RemoteWire = {
    send: (frame) => {
      if (dropToServer.drop) return;
      for (const rec of serverParser.push(frame)) serverDeliver?.(rec);
    },
    onRecord: (listener) => {
      clientDeliver = listener;
      return () => {
        clientDeliver = undefined;
      };
    },
    close: () => {},
  };
  const serverWire: RemoteWire = {
    send: (frame) => {
      for (const rec of clientParser.push(frame)) clientDeliver?.(rec);
    },
    onRecord: (listener) => {
      serverDeliver = listener;
      return () => {
        serverDeliver = undefined;
      };
    },
    close: () => {},
  };
  return { clientChannel, serverChannel, clientWire, serverWire };
}

it('端到端加密心跳：空闲发 ping 获 pong 续命，静默断连后按 HEARTBEAT_TIMEOUT 关闭', async () => {
  const dropState = { drop: false };
  const { clientChannel, serverChannel, clientWire, serverWire } = createPeerPair(dropState);
  let closedReason: string | undefined;
  const server = new RemotePeer(serverChannel, serverWire, {});
  const client = new RemotePeer(
    clientChannel,
    clientWire,
    {
      onClose: (reason) => {
        closedReason = reason;
      },
    },
    { heartbeat: true, heartbeatIdleMs: 30, heartbeatTimeoutMs: 90 },
  );
  // 对端正常回 pong 时，超过 heartbeatTimeoutMs 仍保持存活。
  await new Promise((resolve) => setTimeout(resolve, 140));
  expect(closedReason).toBeUndefined();
  // 模拟静默断网：丢弃发往服务端的帧，客户端应在超时后以 HEARTBEAT_TIMEOUT 关闭。
  dropState.drop = true;
  await new Promise((resolve) => setTimeout(resolve, 140));
  expect(closedReason).toBe('HEARTBEAT_TIMEOUT');
  client.close('DONE');
  server.close('DONE');
});

it('请求在途时连接已关闭，serve 结束后不再向已关闭通道发送响应', async () => {
  const { clientChannel, serverChannel, clientWire, serverWire } = createPeerPair();
  let serverSentCount = 0;
  const trackedServerWire: RemoteWire = {
    ...serverWire,
    send: (frame) => {
      serverSentCount += 1;
      serverWire.send(frame);
    },
  };
  let release!: () => void;
  const server = new RemotePeer(serverChannel, trackedServerWire, {
    onRequest: async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { ok: true };
    },
  });
  const client = new RemotePeer(clientChannel, clientWire, {});
  const pending = client.request('workspace.list', {}).catch(() => 'closed');
  await new Promise((resolve) => setTimeout(resolve, 10));
  server.close('SERVICE_INVALIDATED');
  release();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(serverSentCount).toBe(0);
  client.close('DONE');
  await pending;
});
