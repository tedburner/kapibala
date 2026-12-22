import type { UnifiedThreadViewModel } from './index.js';

const XML_ENVELOPE_RE =
  /<(session-reference|conversation_handoff|watch-event|subagent-notification)\b[^>]*>[\s\S]*?<\/\1>/gi;

/** 导出前在纯文本层屏蔽常见凭据，避免先做 HTML 转义后遗漏引号边界。 */
function redactExport(value: string): string {
  return value
    .replace(
      /\b(api[_-]?key|access[_-]?key|client[_-]?secret|token|password|passwd|secret|authorization)(["']?\s*[:=]\s*)(?:(?:bearer|basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;"']+)/gi,
      '$1$2[REDACTED]',
    )
    .replace(/\bBearer\s+[a-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(
      /\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs])[_-][a-z0-9_-]{8,}\b/gi,
      '[REDACTED]',
    )
    .replace(/(:\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[REDACTED]@');
}
/** 剥离用户消息中的内部 XML 溯源包络，保留干净可读的用户提问正文。 */
function stripInternalEnvelopes(text: string): string {
  return text.replace(XML_ENVELOPE_RE, '').trim();
}

/** HTML 实体全量转义，防止导出的离线 HTML 包含未转义标签或脚本注入。 */
function escapeHtml(raw: string): string {
  return redactExport(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 构造安全文件名（剔除非法路径分隔符与控制字符），避免跨平台保存对话框报错。 */
export function buildExportFileName(title: string, ext: 'md' | 'html'): string {
  const safe = redactExport(title || 'kapibala-session')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
  return `${safe || 'kapibala-session'}.${ext}`;
}

/**
 * 将统一会话展示模型导出为结构化 Markdown 文本：
 * 包含会话标题、每轮用户提问、工具调用摘要与完整回答正文，自动剥离内部 XML 包络。
 */
export function exportThreadToMarkdown(thread: UnifiedThreadViewModel): string {
  const lines: string[] = [
    `# ${thread.title || 'Kapibala 会话'}`,
    '',
    `> 引擎：${thread.harness.label || (thread.harness.kind === 'external' ? '外部代理' : 'Kapibala')}`,
    '',
    '---',
    '',
  ];

  for (let i = 0; i < thread.turns.length; i += 1) {
    const turn = thread.turns[i]!;
    const userText = stripInternalEnvelopes(turn.userMessage?.text ?? '');
    if (userText) {
      lines.push(`## 第 ${i + 1} 轮 · 用户`, '', userText, '');
    }

    const toolLines: string[] = [];
    for (const step of turn.processSteps) {
      if (step.kind === 'thinking' && step.text.trim())
        lines.push('### 思考摘要', '', step.text.trim(), '');
      if (step.kind === 'tool_group') {
        for (const tool of step.tools) {
          toolLines.push(`- \`${tool.displayName || tool.name}\` (${tool.status})`);
        }
      }
    }
    if (toolLines.length > 0) {
      lines.push('### 工具调用', '', ...toolLines, '');
    }

    const answer = turn.proseBlocks
      .map((b) => b.text.trim())
      .filter(Boolean)
      .join('\n\n');
    if (answer) {
      lines.push('### 助手回复', '', answer, '');
    }
    lines.push('---', '');
  }

  return redactExport(lines.join('\n'));
}

/**
 * 将统一会话展示模型导出为自包含离线 HTML 文档：
 * 严格全量实体转义、零外部资源依赖、零内联脚本，支持系统浅/暗色自适应阅读。
 */
export function exportThreadToHtml(thread: UnifiedThreadViewModel): string {
  const title = escapeHtml(thread.title || 'Kapibala 会话');
  const engine = escapeHtml(
    thread.harness.label || (thread.harness.kind === 'external' ? '外部代理' : 'Kapibala'),
  );
  const turnSections = thread.turns
    .map((turn, idx) => {
      const userText = stripInternalEnvelopes(turn.userMessage?.text ?? '');
      const tools: string[] = [];
      const thoughts: string[] = [];
      for (const step of turn.processSteps) {
        if (step.kind === 'thinking' && step.text.trim())
          thoughts.push(escapeHtml(step.text.trim()));
        if (step.kind === 'tool_group') {
          for (const tool of step.tools) {
            const label = escapeHtml(tool.displayName || tool.name);
            const status = escapeHtml(tool.status);
            tools.push(`<li><code>${label}</code> <span class="badge">${status}</span></li>`);
          }
        }
      }
      const answer = turn.proseBlocks
        .map((b) => b.text.trim())
        .filter(Boolean)
        .join('\n\n');
      return [
        `<section class="turn">`,
        userText
          ? `<div class="user"><div class="role">第 ${idx + 1} 轮 · 用户</div><pre class="prose">${escapeHtml(userText)}</pre></div>`
          : '',
        thoughts.length
          ? `<details class="tools"><summary>思考摘要</summary><pre class="prose">${thoughts.join('\n\n')}</pre></details>`
          : '',
        tools.length > 0
          ? `<details class="tools"><summary>工具调用（${tools.length}）</summary><ul>${tools.join('')}</ul></details>`
          : '',
        answer
          ? `<div class="assistant"><div class="role">助手回复</div><pre class="prose">${escapeHtml(answer)}</pre></div>`
          : '',
        '</section>',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 32px 20px; background: Canvas; color: CanvasText; font: 15px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; }
  main { max-width: 860px; margin: 0 auto; }
  header { margin-bottom: 24px; padding-bottom: 16px; border-bottom: 1px solid ButtonBorder; }
  h1 { margin: 0 0 6px; font-size: 22px; }
  .meta { color: GrayText; font-size: 13px; }
  .turn { background: Field; border: 1px solid ButtonBorder; border-radius: 10px; padding: 16px 18px; margin-bottom: 16px; }
  .user { background: Canvas; border: 1px solid ButtonBorder; border-radius: 8px; padding: 12px 14px; margin-bottom: 12px; }
  .role { font-size: 12px; font-weight: 600; color: GrayText; margin-bottom: 6px; }
  .prose { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: inherit; }
  .tools { margin: 10px 0; font-size: 13px; color: GrayText; }
  .tools ul { margin: 8px 0 0; padding-left: 18px; }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 999px; border: 1px solid ButtonBorder; font-size: 11px; }
</style>
</head>
<body>
<main>
  <header>
    <h1>${title}</h1>
    <div class="meta">引擎：${engine}</div>
  </header>
  ${turnSections}
</main>
</body>
</html>`;
}
