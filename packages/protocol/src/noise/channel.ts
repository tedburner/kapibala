import { ed25519 } from '@noble/curves/ed25519.js';
import { utf8 } from '../bytes.js';
import { type RandomSource, platformRandom } from '../random.js';
import { type NkComplete, NkHandshake } from './handshake.js';
import {
  type AuthorizationResult,
  type DeviceIntroduction,
  type LinkPreamble,
  REMOTE_PROTOCOL_VERSION,
  decodeAuthorizationResult,
  decodeDeviceIntroduction,
  decodeLinkPreamble,
  encodeAuthorizationResult,
  encodeDeviceIntroduction,
  encodeLinkPreamble,
} from './payloads.js';
import { ProtocolError } from './primitives.js';
import { signDeviceProof, verifyDeviceProof } from './proof.js';
import { MAX_RECORD_PLAINTEXT, RecordParser, openRecord, sealRecord } from './records.js';
import type { TransportCipher } from './transport.js';

/**
 * 端点与传输之间的最小抽象：一帧写出、一帧读入。
 * 前置约束：`receive` 按发送顺序返回完整帧；LAN WebSocket、Tailscale WSS 与 Relay 子连接都要满足有序与完整。
 * 失败边界：对端关闭或超时由适配器以 reject 表达，通道驱动不区分原因，一律视为握手失败。
 */
export interface ByteStream {
  send(frame: Uint8Array): void;
  receive(): Promise<Uint8Array>;
}

/** 握手前言的缺省值：把远程访问通道与同一套件下的其它 NK 用途分开。 */
export const DEFAULT_HANDSHAKE_PROLOGUE = utf8('kapibala-remote/v1');

/** 已完成 Noise 握手并商定记录上限的通道；方向密钥与握手哈希都来自这一次握手。 */
export interface SecureChannel {
  readonly send: TransportCipher;
  readonly receive: TransportCipher;
  readonly handshakeHash: Uint8Array;
  readonly hostStaticKey: Uint8Array;
  readonly maxRecordPlaintext: number;
}

export interface InitiatorOptions {
  /** 邀请或配对记录里的主机静态公钥；握手的全部意义就是验证它。 */
  readonly hostStaticKey: Uint8Array;
  readonly deviceSecretKey: Uint8Array;
  readonly deviceName: string;
  /** 首次配对时携带；已配对设备省略，主机按设备公钥识别。 */
  readonly invitationCode?: Uint8Array;
  readonly prologue?: Uint8Array;
  readonly random?: RandomSource;
  readonly maxRecordPlaintext?: number;
}

export interface ResponderOptions {
  readonly staticKey: Uint8Array;
  readonly prologue?: Uint8Array;
  readonly random?: RandomSource;
  readonly maxRecordPlaintext?: number;
  /**
   * 设备裁决：在设备证明已验证之后调用，返回授权、待人工确认或拒绝。
   * 失败边界：抛错等同于拒绝（原因码 AUTHORIZATION_FAILED），不会把未裁决的连接留在通道上。
   */
  readonly authorize: (
    device: DeviceIntroduction,
    channel: SecureChannel,
  ) => Promise<AuthorizationResult> | AuthorizationResult;
}

export interface InitiatorResult {
  readonly channel: SecureChannel;
  readonly authorization: AuthorizationResult;
  readonly devicePublicKey: Uint8Array;
}

export interface ResponderResult {
  readonly channel: SecureChannel;
  readonly device: DeviceIntroduction;
  readonly authorization: AuthorizationResult;
}

function negotiate(local: LinkPreamble, remote: LinkPreamble): number {
  return Math.min(local.maxRecordPlaintext, remote.maxRecordPlaintext);
}

function toChannel(complete: NkComplete, maxRecordPlaintext: number): SecureChannel {
  return {
    send: complete.send,
    receive: complete.receive,
    handshakeHash: complete.handshakeHash,
    hostStaticKey: complete.hostStaticKey,
    maxRecordPlaintext,
  };
}

/** 发送一条授权结果记录；待确认之后的最终结果也走这里。 */
export function sealAuthorizationResult(
  channel: SecureChannel,
  result: AuthorizationResult,
): Uint8Array {
  return sealRecord(channel.send, encodeAuthorizationResult(result), channel.maxRecordPlaintext);
}

/** 读取一条授权结果：帧里必须恰好是一条记录，多出来的字节视为协议错误。 */
export async function readAuthorizationResult(
  channel: SecureChannel,
  stream: ByteStream,
): Promise<AuthorizationResult> {
  const parser = new RecordParser(channel.maxRecordPlaintext);
  const records = parser.push(await stream.receive());
  if (records.length !== 1 || parser.pending !== 0) throw new ProtocolError('INVALID_RECORD_FRAME');
  return decodeAuthorizationResult(openRecord(channel.receive, records[0]!));
}

/**
 * 访问端发起握手：验证主机公钥，随后在加密通道里提交设备身份并等待授权结果。
 * 前置约束：主机公钥必须来自邀请或配对记录，不得来自本次连接的自声明。
 * 失败边界：主机公钥不符、版本不兼容、记录认证失败都抛错，调用方关闭连接并显示原因；
 *   授权结果为 rejected 时以返回值交回原因码，由调用方决定提示与清理。
 */
export async function initiateChannel(
  stream: ByteStream,
  options: InitiatorOptions,
): Promise<InitiatorResult> {
  const local: LinkPreamble = {
    version: REMOTE_PROTOCOL_VERSION,
    maxRecordPlaintext: Math.max(
      1024,
      Math.min(options.maxRecordPlaintext ?? MAX_RECORD_PLAINTEXT, MAX_RECORD_PLAINTEXT),
    ),
  };
  const handshake = new NkHandshake({
    role: 'initiator',
    remoteStatic: options.hostStaticKey,
    prologue: options.prologue ?? DEFAULT_HANDSHAKE_PROLOGUE,
    // 未显式注入时使用平台随机源；不允许「没有随机源就退化握手」。
    random: options.random ?? platformRandom(),
  });
  stream.send(handshake.writeFirstMessage(encodeLinkPreamble(local)));
  const { payload, complete } = handshake.readSecondMessage(await stream.receive());
  const channel = toChannel(complete, negotiate(local, decodeLinkPreamble(payload)));
  const introduction: DeviceIntroduction = {
    deviceName: options.deviceName,
    invitationCode: options.invitationCode ?? new Uint8Array(32),
    devicePublicKey: ed25519.getPublicKey(options.deviceSecretKey),
    proof: signDeviceProof(options.deviceSecretKey, channel.handshakeHash),
  };
  stream.send(
    sealRecord(channel.send, encodeDeviceIntroduction(introduction), channel.maxRecordPlaintext),
  );
  return {
    channel,
    authorization: await readAuthorizationResult(channel, stream),
    devicePublicKey: introduction.devicePublicKey,
  };
}

/**
 * 主机端应答握手：完成 NK 后读取设备身份、验证证明并交由裁决回调。
 * 前置约束：共享关闭或服务未就绪时调用方不应进入本函数；进入后任何失败都要关闭连接。
 * 失败边界：证明无效直接回 DEVICE_PROOF_INVALID 并关闭，不进入裁决；裁决抛错按 AUTHORIZATION_FAILED 处理。
 * 设计取舍：证明先于邀请码校验——邀请码只在证明有效后才值得比较，避免未持有设备私钥的对端借此探测邀请码。
 */
export async function respondChannel(
  stream: ByteStream,
  options: ResponderOptions,
): Promise<ResponderResult> {
  const local: LinkPreamble = {
    version: REMOTE_PROTOCOL_VERSION,
    maxRecordPlaintext: Math.max(
      1024,
      Math.min(options.maxRecordPlaintext ?? MAX_RECORD_PLAINTEXT, MAX_RECORD_PLAINTEXT),
    ),
  };
  const handshake = new NkHandshake({
    role: 'responder',
    staticKey: options.staticKey,
    prologue: options.prologue ?? DEFAULT_HANDSHAKE_PROLOGUE,
    // 同上：主机侧同样必须取到 CSPRNG，缺少随机源时由调用方关闭远程入口。
    random: options.random ?? platformRandom(),
  });
  // 仅对已通过 NK 验证的首帧响应。版本不同也先返回本端加密前导，使发起方能明确提示升级。
  const first = handshake.readFirstMessage(await stream.receive());
  let remote: LinkPreamble;
  try {
    remote = decodeLinkPreamble(first);
  } catch (error) {
    if (error instanceof ProtocolError && error.message === 'PROTOCOL_VERSION_MISMATCH') {
      stream.send(handshake.writeSecondMessage(encodeLinkPreamble(local)).message);
    }
    throw error;
  }
  const { message, complete } = handshake.writeSecondMessage(encodeLinkPreamble(local));
  stream.send(message);
  const channel = toChannel(complete, negotiate(local, remote));
  const parser = new RecordParser(channel.maxRecordPlaintext);
  const records = parser.push(await stream.receive());
  if (records.length !== 1 || parser.pending !== 0) throw new ProtocolError('INVALID_RECORD_FRAME');
  const device = decodeDeviceIntroduction(openRecord(channel.receive, records[0]!));
  let authorization: AuthorizationResult;
  if (!verifyDeviceProof(device.devicePublicKey, device.proof, channel.handshakeHash)) {
    authorization = { status: 'rejected', reasonCode: 'DEVICE_PROOF_INVALID' };
  } else {
    authorization = await Promise.resolve()
      .then(() => options.authorize(device, channel))
      .catch(
        (): AuthorizationResult => ({ status: 'rejected', reasonCode: 'AUTHORIZATION_FAILED' }),
      );
  }
  stream.send(sealAuthorizationResult(channel, authorization));
  return { channel, device, authorization };
}
