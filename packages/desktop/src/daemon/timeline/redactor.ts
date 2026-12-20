import { REMOTE_LIMITS, type TimelineItem } from '@kiturone/kapibala-protocol/remote';
import { clampUtf8ByCodePoint } from './coalescer.js';

/**
 * 远程展示脱敏规则集合：覆盖常见 API Key、Bearer 令牌、私钥段、以及 Windows/POSIX 绝对路径（含短路径）。
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // file:// URI、Windows UNC 共享路径、Windows 盘符路径（含正/反斜杠与短路径）与 POSIX 绝对路径
  /\bfile:\/\/[^\s"'`<>|)]+/gi,
  /(?:^|[\s"'`(])(\\\\[^\\/\s"'`<>|]+\\[^\s"'`<>|)]+)/g,
  /\b[A-Za-z]:[\\/](?:[^\s"'`<>|]+[\\/])*[^\s"'`<>|]+/g,
  /(?:^|[\s"'`(])(\/(?:Users|home|root|var|etc|opt|tmp|private|Volumes|Library|mnt)\/[^\s"'`<>|)]+)/g,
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
      if (typeof group1 === 'string' && match.endsWith(group1)) {
        return `${match.slice(0, match.length - group1.length)}[REDACTED_PATH]`;
      }
      if (/^(?:[A-Za-z]:[\\/]|file:\/\/)/i.test(match)) return '[REDACTED_PATH]';
      return '[REDACTED]';
    });
    out = next;
  }
  return { text: out, redacted: changed };
}

/** 每块只保留尚不能确认安全的词元。不可撤回的增量绝不先发送敏感前缀，超长词元吞至分隔符。 */
export class StatefulBlockRedactor {
  private readonly sessions = new Map<string, Map<string, { tail: string; discard: boolean }>>();

  /** 有未发送的词元时，展示快照与远程增量边界不一致。 */
  hasPending(sessionId: string) {
    return this.sessions.has(sessionId);
  }

  /** 清理某个会话的脱敏块状态（换代或权限变更时调用）。 */
  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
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
        const blocks = this.sessions.get(item.sessionId);
        const key = JSON.stringify([item.epoch, item.messageId, item.blockId]);
        const state = blocks?.get(key) ?? { tail: '', discard: false };
        let raw = state.tail + text;
        if (state.discard) {
          const end = raw.search(/\s/u);
          if (end === -1) raw = '';
          else {
            raw = raw.slice(end);
            state.discard = false;
          }
        }
        // 完整多行私钥先整体替换，起始标记不完整或确为私钥头时保留到后续块；非私钥头（如 CERTIFICATE/PUBLIC KEY）不截留。
        raw = raw.replace(
          /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
          '[REDACTED]',
        );
        const pemMatch = /-----BEGIN(?: [A-Z ]*PRIVATE KEY-----|[^\n]*$)/.exec(raw);
        const pem = pemMatch ? pemMatch.index : -1;
        const tail = raw.match(/(?:\bBearer\s+)?[^\s"'<>，。；）)]*$/iu)?.[0] ?? '';
        const split = item.terminal ? raw.length : pem >= 0 ? pem : raw.length - tail.length;
        text = redactRemoteText(raw.slice(0, split)).text;
        state.tail = raw.slice(split);
        if (!item.terminal && state.tail.length > 4096) {
          text += '[REDACTED]';
          state.tail = pem >= 0 ? '-----BEGIN PRIVATE KEY-----' : '';
          state.discard = pem < 0;
          truncated = true;
        }
        if (item.terminal || (!state.tail && !state.discard)) {
          if (blocks?.delete(key) && !blocks.size) this.sessions.delete(item.sessionId);
        } else if (blocks) blocks.set(key, state);
        else this.sessions.set(item.sessionId, new Map([[key, state]]));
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
