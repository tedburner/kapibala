/** 展示前统一遮盖本机路径；工具参数和产物由各投影直接丢弃，不依赖正文匹配。 */
export function remoteText(value: string): string {
  return value.replace(
    /(?:file:\/\/\/|(?<![\w])[a-zA-Z]:[\\/]|\\\\|(?<![\w:/])\/(?!\/))[^\s"'<>，。；）)]+/gu,
    '[REDACTED]',
  );
}

/** 路径与词元分隔符：命中这些字符后，前方的本机路径或凭据词元必然闭合，可安全脱敏刷出。 */
const STREAM_BOUNDARY_RE = /[\s"'<>，。；）)]/u;
/** 可能启动本机路径或 ASCII 凭据的字符；纯中文等非 ASCII 文本无需滞留缓冲。 */
const POSSIBLE_SENSITIVE_TAIL_RE = /[\x21-\x7e]/;
/** 已进入本机路径形态的尾部前缀，用于超长无空格路径的有界吞并。 */
const ACTIVE_PATH_START_RE = /^(?:file:\/\/\/|[a-zA-Z]:[\\/]|\\\\|\/(?!\/))/u;
/** 单个流式块未闭合尾部的最大缓冲长度，防止超长无空格文本无限占用内存。 */
const MAX_STREAM_TAIL_CHARS = 4096;

/** 单个流式块的待决文本状态。 */
interface StreamBlockBuffer {
  readonly messageId: string;
  readonly blockId: string;
  readonly kind: 'text' | 'thinking';
  pending: string;
  /** 超长未闭合词元已按上限刷出前缀，后续同词元字符直接丢弃直到遇到分隔符，避免跨窗泄漏残片。 */
  swallowingToken: boolean;
  /** 进入吞尾模式后尚未补发 `[REDACTED]` 标记时为真；若紧接着出现分隔符则无需多打标记。 */
  needsSwallowMarker: boolean;
}

/** 刷出的一条可下发流式文本增量。 */
export interface FlushedStreamChunk {
  readonly messageId: string;
  readonly blockId: string;
  readonly kind: 'text' | 'thinking';
  readonly text: string;
}

/**
 * 有状态的流式脱敏器：按流式块保留未闭合的词元尾部，避免本机路径或凭据被分片拆开后绕过脱敏。
 * 前置约束：每个远程订阅独占一个实例，并在块结束、流重置或消息提交时显式刷出或清理。
 * 失败边界：遇到超长无空格文本时按有界窗口折中刷出，绝不让单条订阅内存无限增长。
 * 设计取舍：只滞留最后一个可能包含路径或 ASCII 凭据的未闭合词元——
 *   纯中文句子零延迟直出，URL 因保留完整词元上下文不会被误伤，POSIX/Windows/UNC/file URI 跨片均能可靠遮盖。
 */
export class StreamingTextRedactor {
  private readonly blocks = new Map<string, StreamBlockBuffer>();

  constructor(private readonly redact: (text: string) => string) {}

  /** 推入一段流式文本，返回当前已确认安全的脱敏增量（可能为空字符串）。 */
  push(messageId: string, blockId: string, kind: 'text' | 'thinking', chunk: string): string {
    if (!chunk) return '';
    let state = this.blocks.get(blockId);
    if (!state) {
      state = {
        messageId,
        blockId,
        kind,
        pending: '',
        swallowingToken: false,
        needsSwallowMarker: false,
      };
      this.blocks.set(blockId, state);
    }
    let output = '';
    let remaining = chunk;
    if (state.swallowingToken) {
      const end = findFirstBoundary(remaining);
      if (end === -1) {
        if (state.needsSwallowMarker) {
          output += '[REDACTED]';
          state.needsSwallowMarker = false;
        }
        return output;
      }
      if (end > 0 && state.needsSwallowMarker) {
        output += '[REDACTED]';
      }
      state.swallowingToken = false;
      state.needsSwallowMarker = false;
      remaining = remaining.slice(end);
    }
    state.pending += remaining;
    const lastBoundary = findLastBoundary(state.pending);
    if (lastBoundary !== -1) {
      const stable = state.pending.slice(0, lastBoundary + 1);
      state.pending = state.pending.slice(lastBoundary + 1);
      output += remoteText(this.redact(stable));
    }
    if (state.pending && !POSSIBLE_SENSITIVE_TAIL_RE.test(state.pending)) {
      output += remoteText(this.redact(state.pending));
      state.pending = '';
    } else if (state.pending.length > MAX_STREAM_TAIL_CHARS) {
      if (ACTIVE_PATH_START_RE.test(state.pending)) {
        output += '[REDACTED]';
        state.pending = '';
        state.swallowingToken = true;
        state.needsSwallowMarker = false;
      } else {
        const sanitized = remoteText(this.redact(state.pending));
        const needsMarker = sanitized === state.pending || !sanitized.endsWith('[REDACTED]');
        output += sanitized;
        state.pending = '';
        state.swallowingToken = true;
        state.needsSwallowMarker = needsMarker;
      }
    }
    if (!state.pending && !state.swallowingToken) this.blocks.delete(blockId);
    return output;
  }

  /** 块结束时刷出该块残留的未闭合尾部并释放状态。 */
  flushBlock(blockId: string): FlushedStreamChunk | undefined {
    const state = this.blocks.get(blockId);
    if (!state) return undefined;
    this.blocks.delete(blockId);
    if (!state.pending) return undefined;
    const text = remoteText(this.redact(state.pending));
    if (!text) return undefined;
    return { messageId: state.messageId, blockId: state.blockId, kind: state.kind, text };
  }

  /** 流重置或消息提交时丢弃关联消息的暂存状态；提交消息自带完整权威投影。 */
  clearMessage(messageId: string): void {
    for (const [blockId, state] of this.blocks) {
      if (state.messageId === messageId) this.blocks.delete(blockId);
    }
  }

  /** 清空全部暂存状态（切换槽位或释放订阅时调用）。 */
  clear(): void {
    this.blocks.clear();
  }
}

function findFirstBoundary(text: string): number {
  const match = STREAM_BOUNDARY_RE.exec(text);
  return match ? match.index : -1;
}

function findLastBoundary(text: string): number {
  for (let index = text.length - 1; index >= 0; index--) {
    if (STREAM_BOUNDARY_RE.test(text[index]!)) return index;
  }
  return -1;
}

/** 按 UTF-8 边界截断到字节上限；不切断多字节字符，超出时附带截断标记。 */
export function clampText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buffer = Buffer.from(text, 'utf8');
  const marker =
    maxBytes >= Buffer.byteLength('\n…（内容过长，已截断）')
      ? '\n…（内容过长，已截断）'
      : maxBytes >= 3
        ? '…'
        : '';
  let end = Math.max(0, maxBytes - Buffer.byteLength(marker));
  // 只回退落在字符内部的续字节（10xxxxxx）；若边界正好落在字符起点，直接按位截断即可。
  // 多退一个字节会让最后一个字符残缺，解码出替换符，历史里就会出现「半个汉字」。
  while (end > 0 && (buffer[end]! & 0b1100_0000) === 0b1000_0000) end--;
  return `${buffer.subarray(0, end).toString('utf8')}${marker}`;
}
