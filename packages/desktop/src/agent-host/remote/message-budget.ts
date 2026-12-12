import { REMOTE_LIMITS, type RemoteMessage } from '@kiturone/kapibala-protocol/remote';

const marker = '\n…（内容过长，已截断）';
const maxText = 64 * 1024;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

/**
 * 整条消息共用一个预算，包含元数据和 JSON 转义。保留原消息身份，用最后一个可见文本块标明省略。
 * 工具参数不可截一半展示，放不下整个工具块时用纯文本提示替代。只对超限块二分查找前缀。
 */
export function fitMessage(message: RemoteMessage): RemoteMessage {
  const blocks: RemoteMessage['blocks'] = [];
  let remaining = REMOTE_LIMITS.messageBodyBytes - size({ ...message, blocks });
  for (const [index, block] of message.blocks.entries()) {
    const more = index < message.blocks.length - 1;
    const cost = size(block) + (index ? 1 : 0);
    // 后续仍有块时为独立截断提示保留空间，确保不会无提示丢尾。
    if (
      cost <= remaining - (more ? 256 : 0) &&
      block.text.length <= maxText &&
      (index < 511 || !more)
    ) {
      blocks.push(block);
      remaining -= cost;
      continue;
    }
    const tail = {
      id: block.id,
      kind: block.kind === 'thinking' ? ('thinking' as const) : ('text' as const),
      state: block.state,
      revision: block.revision,
      text: marker,
    };
    const available = remaining - (index ? 1 : 0);
    if (size(tail) > available) tail.id = `truncated-${index}`;
    if (size(tail) > available) throw new Error('PAYLOAD_TOO_LARGE');
    if (block.kind === 'text' || block.kind === 'thinking') {
      tail.text = fitPrefix(block.text, available - size(tail));
    }
    blocks.push(tail);
    break;
  }
  return { ...message, blocks };
}

/** 以编码后字节数和协议字符数双重限幅；边界落在代理对中间时退回一个码元。 */
function fitPrefix(text: string, budget: number): string {
  let low = 0;
  let high = Math.min(text.length, maxText - marker.length);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (size(text.slice(0, mid)) - 2 <= budget) low = mid;
    else high = mid - 1;
  }
  if (low && /[\uD800-\uDBFF]/.test(text[low - 1]!)) low--;
  return text.slice(0, low) + marker;
}
