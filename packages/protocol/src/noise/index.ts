/** Noise 通道入口：握手、传输、记录分帧、设备证明与通道驱动。 */
export {
  DEFAULT_HANDSHAKE_PROLOGUE,
  type ByteStream,
  type InitiatorOptions,
  type InitiatorResult,
  type ResponderOptions,
  type ResponderResult,
  type SecureChannel,
  initiateChannel,
  readAuthorizationResult,
  respondChannel,
  sealAuthorizationResult,
} from './channel.js';
export {
  NOISE_PROTOCOL_NAME,
  type NkComplete,
  type NkHandshakeOptions,
  NkHandshake,
  type NoiseRole,
} from './handshake.js';
export {
  type AuthorizationResult,
  type DeviceIntroduction,
  INVITATION_CODE_LENGTH,
  type LinkPreamble,
  MAX_DEVICE_NAME_BYTES,
  MIN_RECORD_PLAINTEXT,
  REMOTE_PROTOCOL_VERSION,
  decodeAuthorizationResult,
  decodeDeviceIntroduction,
  decodeLinkPreamble,
  encodeAuthorizationResult,
  encodeDeviceIntroduction,
  encodeLinkPreamble,
} from './payloads.js';
export {
  DEVICE_KEY_LENGTH,
  DEVICE_PROOF_LENGTH,
  deviceFingerprint,
  formatFingerprintDigest,
  generateDeviceKey,
  shortDeviceFingerprint,
  signDeviceProof,
  verifyDeviceProof,
} from './proof.js';
export {
  MAX_RECORD_CIPHERTEXT,
  MAX_RECORD_FRAME,
  MAX_RECORD_PLAINTEXT,
  RECORD_HEADER_LENGTH,
  RecordParser,
  RecordReader,
  openRecord,
  sealRecord,
} from './records.js';
export { ProtocolError } from './primitives.js';
export { ed25519PublicKey, sha256Hex, x25519PublicKey } from './keys.js';
export type { TransportCipher, TransportPair } from './transport.js';
