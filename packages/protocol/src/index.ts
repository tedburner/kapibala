/** 协议包总入口：只放各子路径共用的版本与错误类型，具体契约从各自子路径导入。 */
export const PROTOCOL_VERSIONS = Object.freeze({
  remote: 2,
  relay: 1,
});
export {
  concat,
  equalBytes,
  fromBase64,
  fromBase64Url,
  fromHex,
  fromUtf8,
  sliceCopy,
  toBase64,
  toBase64Url,
  toHex,
  utf8,
} from './bytes.js';
export { ProtocolError } from './noise/primitives.js';
export { DeterministicRandom, type RandomSource, platformRandom } from './random.js';
