import type { ViewMessage } from '@kiturone/kapibala-host/view-model';
/** 副栏仅读取宿主已脱敏的正文和工具结果，按最新消息优先截取，限制单帧字节预算。 */
export function splitRows(messages: readonly ViewMessage[]): string[] {
  const rows: string[] = [];
  let remaining = 120000;
  for (let i = messages.length - 1; i >= 0 && remaining > 0 && rows.length < 200; i--) {
    const msg = messages[i]!;
    const body = msg.blocks
      .map((b) =>
        b.tool
          ? [b.tool.displayName, b.tool.status, b.tool.result].filter(Boolean).join(' · ')
          : b.kind === 'text'
            ? b.text
            : b.kind === 'image'
              ? '[图片]'
              : '',
      )
      .filter(Boolean)
      .join('\n');
    if (!body) continue;
    const row = `${msg.role === 'user' ? '你' : '助手'}\n${body}`.slice(
      0,
      Math.min(16000, remaining),
    );
    rows.unshift(row);
    remaining -= row.length;
  }
  return rows;
}
