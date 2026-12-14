/** 协议包总入口：只放各子路径共用的版本与错误类型，具体契约从各自子路径导入。 */
export const PROTOCOL_VERSIONS = Object.freeze({
  remote: 1,
  relay: 1,
});
export { ProtocolError } from './noise/primitives.js';
export { DeterministicRandom, type RandomSource, platformRandom } from './random.js';
