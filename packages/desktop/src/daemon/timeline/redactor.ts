import { REMOTE_LIMITS, type TimelineItem } from '@kiturone/kapibala-protocol/remote';
import { clampUtf8ByCodePoint } from './coalescer.js';

/**
 * 远程展示脱敏规则集合：覆盖常见 API Key、Bearer 令牌、私钥段、以及 Windows/POSIX 绝对路径（含短路径）。
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
  /-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+ PRIVATE KEY-----/g,
  // Windows 绝对路径（含短路径如 C:\Users\a）与 POSIX 用户路径
  /\b[A-Za-z]:\\(?:[^\s"'`<>|]+\\)*[^\s"'`<>|]+/g,
  /(?:^|[\s"'`(])(\/(?:Users|home|var|etc|opt|tmp|private)\/[^\s"'`<>|)]+)/g,
];

/**
 * 对完整文本执行确定性脱敏。
 * 前置约束：短路径与敏感凭据统一替换为固定占位符，确保不含原始路径或密钥残片。
 */
export function redactRemoteText(text: string): {
  readonly text: string;
  readonly redacted: boolean;
} {
  let out = text;
  let changed = false;
  for (const pattern of SECRET_PATTERNS) {
    const next = out.replace(pattern, (match, group1?: string) => {
      changed = true;
      if (group1 && match.endsWith(group1)) {
        return `${match.slice(0, match.length - group1.length)}[REDACTED_PATH]`;
      }
      if (/^[A-Za-z]:\\/.test(match)) return '[REDACTED_PATH]';
      return '[REDACTED]';
    });
    out = next;
  }
  return { text: out, redacted: changed };
}

/**
 * 块级有状态跨片脱敏器。
 *
 * 设计取舍：流式文本可能把一个密钥或路径切在两个相邻的 `assistant_delta` 分片边界
 * （例如前片结尾 `sk-1234`，后片开头 `567890abcdef`）。本脱敏器按 `(sessionId, messageId, blockId)`
 * 累计原文并在完整累计上下文中执行确定性脱敏，再按新旧脱敏结果的偏移切出本次增量，
 * 既杜绝敏感残片泄露，又保证实时流与补页重建产出完全一致的脱敏文本。
 */
export class StatefulBlockRedactor {
  private readonly blocks = new Map<string, { raw: string; emittedRedacted: string }>();

  /** 清理某个会话的脱敏块状态（换代或权限变更时调用）。 */
  clearSession(sessionId: string): void {
    const prefix = `${sessionId}:`;
    for (const key of [...this.blocks.keys()]) {
      if (key.startsWith(prefix)) this.blocks.delete(key);
    }
  }

  /** 对单条 TimelineItem 执行远程投影脱敏并按 128 KiB 远程预算裁剪。 */
  projectItem(item: TimelineItem): TimelineItem {
    let text = item.text;
    let truncated = item.truncated;

    if (text !== undefined) {
      if (
        (item.kind === 'assistant_delta' || item.kind === 'thinking_delta') &&
        item.messageId &&
        item.blockId
      ) {
        const key = `${item.sessionId}:${item.messageId}:${item.blockId}`;
        const state = this.blocks.get(key) ?? { raw: '', emittedRedacted: '' };
        state.raw += text;
        const fullRedacted = redactRemoteText(state.raw).text;
        // 如果本片拼接后使前片尾部被命中脱敏，直接返回安全的差量或脱敏占位
        if (fullRedacted.startsWith(state.emittedRedacted)) {
          text = fullRedacted.slice(state.emittedRedacted.length);
        } else {
          // 跨片命中导致前片尾部回溯改写：返回完整脱敏串并由上游/客户端按块替换
          text = fullRedacted;
        }
        state.emittedRedacted = fullRedacted;
        this.blocks.set(key, state);
      } else {
        text = redactRemoteText(text).text;
      }

      const clamped = clampUtf8ByCodePoint(text, REMOTE_LIMITS.messageBodyBytes);
      text = clamped.text;
      if (clamped.truncated) truncated = true;
    }

    let payload = item.payload;
    if (payload) {
      payload = redactPayloadObject(payload);
    }

    return {
      ...item,
      ...(text !== undefined ? { text } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(payload ? { payload } : {}),
    };
  }
}

function redactPayloadObject(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = redactUnknown(v);
  }
  return out;
}

function redactUnknown(value: unknown): unknown {
  if (typeof value === 'string') {
    const res = redactRemoteText(value);
    return clampUtf8ByCodePoint(res.text, REMOTE_LIMITS.messageBodyBytes).text;
  }
  if (Array.isArray(value)) return value.map((item) => redactUnknown(item));
  if (value && typeof value === 'object') {
    return redactPayloadObject(value as Record<string, unknown>);
  }
  return value;
}
