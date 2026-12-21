import { fromUtf8, utf8 } from '../bytes.js';
import { ProtocolError } from './primitives.js';
import { DEVICE_KEY_LENGTH, DEVICE_PROOF_LENGTH } from './proof.js';
import { MAX_RECORD_PLAINTEXT } from './records.js';

/** 远程握手轮廓的版本；直接升级至 v2，两端必须一致，不做旧端兼容式协商。 */
export const REMOTE_PROTOCOL_VERSION = 2;
/** 邀请码固定 32 字节，由主机 CSPRNG 生成。 */
export const INVITATION_CODE_LENGTH = 32;
/** 设备名的 UTF-8 上限。 */
export const MAX_DEVICE_NAME_BYTES = 64;
/** 配对标识或拒绝原因码的 UTF-8 上限。 */
export const MAX_STATUS_TEXT_BYTES = 64;
/** 链路前言里允许协商的最小记录上限，防止对端把上限压到连一条状态消息都放不下。 */
export const MIN_RECORD_PLAINTEXT = 1024;

/** 握手第一条消息里的链路前言：版本与本端能接收的最大记录明文。 */
export interface LinkPreamble {
  readonly version: number;
  readonly maxRecordPlaintext: number;
}

export function encodeLinkPreamble(preamble: LinkPreamble): Uint8Array {
  const out = new Uint8Array(8);
  out[0] = preamble.version;
  new DataView(out.buffer).setUint32(4, preamble.maxRecordPlaintext, false);
  return out;
}

/**
 * 解析链路前言。
 * 失败边界：长度、保留位或版本不符一律抛错；版本不同抛 PROTOCOL_VERSION_MISMATCH，由端点向用户显示「版本不兼容」。
 */
export function decodeLinkPreamble(bytes: Uint8Array): LinkPreamble {
  if (bytes.length !== 8 || bytes[1] !== 0 || bytes[2] !== 0 || bytes[3] !== 0)
    throw new ProtocolError('INVALID_HANDSHAKE_PAYLOAD');
  const maxRecordPlaintext = new DataView(bytes.buffer, bytes.byteOffset + 4, 4).getUint32(
    0,
    false,
  );
  if (bytes[0] !== REMOTE_PROTOCOL_VERSION) throw new ProtocolError('PROTOCOL_VERSION_MISMATCH');
  if (maxRecordPlaintext < MIN_RECORD_PLAINTEXT || maxRecordPlaintext > MAX_RECORD_PLAINTEXT)
    throw new ProtocolError('INVALID_HANDSHAKE_PAYLOAD');
  return { version: bytes[0], maxRecordPlaintext };
}

/** 访问端在握手后第一条加密记录里提交的身份材料。 */
export interface DeviceIntroduction {
  readonly deviceName: string;
  /** 首次配对时携带；已配对设备填全零，主机不据此授权。 */
  readonly invitationCode: Uint8Array;
  readonly devicePublicKey: Uint8Array;
  readonly proof: Uint8Array;
}

export function encodeDeviceIntroduction(introduction: DeviceIntroduction): Uint8Array {
  const name = utf8(introduction.deviceName);
  if (
    name.length === 0 ||
    name.length > MAX_DEVICE_NAME_BYTES ||
    introduction.invitationCode.length !== INVITATION_CODE_LENGTH ||
    introduction.devicePublicKey.length !== DEVICE_KEY_LENGTH ||
    introduction.proof.length !== DEVICE_PROOF_LENGTH
  )
    throw new ProtocolError('INVALID_HANDSHAKE_PAYLOAD');
  const out = new Uint8Array(
    2 + name.length + INVITATION_CODE_LENGTH + DEVICE_KEY_LENGTH + DEVICE_PROOF_LENGTH,
  );
  out[0] = REMOTE_PROTOCOL_VERSION;
  out[1] = name.length;
  out.set(name, 2);
  out.set(introduction.invitationCode, 2 + name.length);
  out.set(introduction.devicePublicKey, 2 + name.length + INVITATION_CODE_LENGTH);
  out.set(introduction.proof, 2 + name.length + INVITATION_CODE_LENGTH + DEVICE_KEY_LENGTH);
  return out;
}

/** 解析设备身份材料；长度必须与布局严格一致，多一个字节都拒绝。 */
export function decodeDeviceIntroduction(bytes: Uint8Array): DeviceIntroduction {
  const nameLength = bytes[1] ?? 0;
  const expected =
    2 + nameLength + INVITATION_CODE_LENGTH + DEVICE_KEY_LENGTH + DEVICE_PROOF_LENGTH;
  if (
    nameLength === 0 ||
    nameLength > MAX_DEVICE_NAME_BYTES ||
    bytes.length !== expected ||
    bytes[0] !== REMOTE_PROTOCOL_VERSION
  )
    throw new ProtocolError('INVALID_HANDSHAKE_PAYLOAD');
  // 三段都复制出来：入参是接收缓冲的子视图，调用方复用缓冲时不能让身份材料跟着变。
  const codeStart = 2 + nameLength;
  const keyStart = codeStart + INVITATION_CODE_LENGTH;
  const proofStart = keyStart + DEVICE_KEY_LENGTH;
  return {
    deviceName: fromUtf8(bytes.subarray(2, codeStart)),
    invitationCode: bytes.slice(codeStart, keyStart),
    devicePublicKey: bytes.slice(keyStart, proofStart),
    proof: bytes.slice(proofStart, proofStart + DEVICE_PROOF_LENGTH),
  };
}

export type AuthorizationResult =
  | { readonly status: 'authorized' }
  | { readonly status: 'pairing_pending'; readonly pairingId: string }
  | { readonly status: 'rejected'; readonly reasonCode: string };

const STATUS_BYTE = { authorized: 1, pairing_pending: 2, rejected: 3 } as const;

export function encodeAuthorizationResult(result: AuthorizationResult): Uint8Array {
  const text =
    result.status === 'pairing_pending'
      ? result.pairingId
      : result.status === 'rejected'
        ? result.reasonCode
        : '';
  const body = utf8(text);
  if (body.length > MAX_STATUS_TEXT_BYTES) throw new ProtocolError('INVALID_HANDSHAKE_PAYLOAD');
  const out = new Uint8Array(3 + body.length);
  out[0] = REMOTE_PROTOCOL_VERSION;
  out[1] = STATUS_BYTE[result.status];
  out[2] = body.length;
  out.set(body, 3);
  return out;
}

export function decodeAuthorizationResult(bytes: Uint8Array): AuthorizationResult {
  const length = bytes[2] ?? 0;
  if (
    length > MAX_STATUS_TEXT_BYTES ||
    bytes.length !== 3 + length ||
    bytes[0] !== REMOTE_PROTOCOL_VERSION
  )
    throw new ProtocolError('INVALID_HANDSHAKE_PAYLOAD');
  const text = fromUtf8(bytes.subarray(3));
  if (bytes[1] === STATUS_BYTE.authorized && length === 0) return { status: 'authorized' };
  if (bytes[1] === STATUS_BYTE.pairing_pending) {
    if (length === 0) throw new ProtocolError('INVALID_HANDSHAKE_PAYLOAD');
    return { status: 'pairing_pending', pairingId: text };
  }
  if (bytes[1] === STATUS_BYTE.rejected) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(text)) throw new ProtocolError('INVALID_HANDSHAKE_PAYLOAD');
    return { status: 'rejected', reasonCode: text };
  }
  throw new ProtocolError('INVALID_HANDSHAKE_PAYLOAD');
}
