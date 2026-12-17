/**
 * 重导出平台无关的纯字节 `RelaySendWindow`（零 `Buffer` 依赖），确保桌面与移动端行为逐字节一致。
 */
export { MAX_RELAY_CHUNK_BYTES, RelaySendWindow } from '@kiturone/kapibala-protocol/relay';
