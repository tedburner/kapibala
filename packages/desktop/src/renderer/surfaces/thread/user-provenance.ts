/**
 * @fileoverview 用户消息气泡溯源包络解析器（从 `TurnItem.tsx` 拆出以遵守 450 行上限）。
 *
 * 设计取舍：纯函数剥离 `<session-reference>`、`<file-reference>`、`<conversation_handoff>`、
 * `<watch-event>` 与 `<subagent-notification>` 包络，转换为紧凑徽标与干净用户输入，
 * 避免长引用正文刷满聊天窗口。
 */

/** 用户消息气泡解析出的结构化溯源元数据（防原始 XML 包络直接泄漏到屏幕）。 */
export interface ParsedUserProvenance {
  readonly cleanText: string;
  readonly handoffFromTitle?: string;
  readonly references: readonly {
    readonly id: string;
    readonly label: string;
    readonly role?: string;
    readonly count?: number;
  }[];
  readonly systemSummary?: string;
}

const SESSION_REF_BLOCK_RE = /<session-reference\s+([^>]*)>[\s\S]*?<\/session-reference>/gi;
const FILE_REF_BLOCK_RE = /<file-reference\s+([^>]*)>[\s\S]*?<\/file-reference>/gi;
const HANDOFF_BLOCK_RE = /<conversation_handoff>\s*([\s\S]*?)<\/conversation_handoff>/gi;
const ATTR_PAIR_RE = /([a-zA-Z_][a-zA-Z0-9_-]*)="([^"]*)"/g;

function parseXmlAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of attrSource.matchAll(ATTR_PAIR_RE)) {
    if (m[1] && m[2] !== undefined) attrs[m[1]] = m[2];
  }
  return attrs;
}

/**
 * 纯函数剥离用户消息中的 `<session-reference>`、`<file-reference>`、`<conversation_handoff>`、
 * `<watch-event>` 与 `<subagent-notification>` 包络，转换为可读徽标与干净的用户输入文本。
 */
export function parseUserMessageProvenance(rawText: string): ParsedUserProvenance {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('<watch-event ')) {
    const firstTagEnd = trimmed.indexOf('>');
    const attrs = firstTagEnd > 0 ? parseXmlAttributes(trimmed.slice(13, firstTagEnd)) : {};
    return {
      cleanText: '',
      references: [],
      systemSummary: `监视事件已触发 · ${attrs.target || attrs.kind || '文件或端口变化'}`,
    };
  }
  if (trimmed.startsWith('<subagent-notification ')) {
    const firstTagEnd = trimmed.indexOf('>');
    const attrs = firstTagEnd > 0 ? parseXmlAttributes(trimmed.slice(23, firstTagEnd)) : {};
    return {
      cleanText: '',
      references: [],
      systemSummary: `↳ 子代理通知 · ${attrs.description || attrs.role || attrs.agentId || '子代理任务'}`,
    };
  }

  const references: Array<{ id: string; label: string; role?: string; count?: number }> = [];
  const seenRecordIds = new Set<string>();
  const bySession = new Map<string, { id: string; label: string; role?: string; count?: number }>();
  let handoffFromTitle: string | undefined;

  let working = rawText.replace(SESSION_REF_BLOCK_RE, (_full, attrStr: string) => {
    const attrs = parseXmlAttributes(attrStr);
    const sessionId = attrs.session ?? 'session';
    const recordId = attrs.record;
    const title = attrs.title?.trim() || `会话 ${sessionId.slice(0, 8)}`;
    const id = recordId ? `${sessionId}:${recordId}` : sessionId;
    if (!seenRecordIds.has(id)) {
      seenRecordIds.add(id);
      const existing = bySession.get(sessionId);
      if (existing) {
        existing.count = (existing.count ?? 1) + 1;
      } else {
        const entry = {
          id,
          label: title,
          ...(attrs.role ? { role: attrs.role } : {}),
        };
        bySession.set(sessionId, entry);
        references.push(entry);
      }
    }
    return '';
  });

  working = working.replace(FILE_REF_BLOCK_RE, (_full, attrStr: string) => {
    const attrs = parseXmlAttributes(attrStr);
    const relPath = attrs.path?.trim() || 'file';
    const lineRange = attrs.lines?.trim() ? `#${attrs.lines.trim()}` : '';
    const projectPrefix = attrs.project?.trim() ? `${attrs.project.trim()}/` : '';
    const id = `file:${projectPrefix}${relPath}${lineRange}`;
    if (!seenRecordIds.has(id)) {
      seenRecordIds.add(id);
      references.push({ id, label: `${projectPrefix}${relPath}${lineRange}` });
    }
    return '';
  });

  working = working.replace(HANDOFF_BLOCK_RE, (_full, inner: string) => {
    const titleMatch = /原会话：([^）)\n]+)/.exec(inner);
    handoffFromTitle = titleMatch?.[1]?.trim() || '历史对话';
    return '';
  });

  return {
    cleanText: working.trim(),
    handoffFromTitle,
    references,
  };
}
