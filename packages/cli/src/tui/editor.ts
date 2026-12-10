/** 普通聊天草稿快照；cursor 为 UTF-16 边界，秘密问答不得使用此历史模型。 */
export interface EditorSnapshot {
  text: string;
  cursor: number;
}

/** 终端可见输入窗口；坐标只属于 TUI，不进入跨端 ViewModel 或 canonical。 */
export interface EditorLayout {
  lines: readonly string[];
  cursor: { row: number; column: number };
  firstRow: number;
  totalRows: number;
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const normalize = (text: string) => text.replace(/\r\n?/g, '\n');

/** 判断单个 UTF-16 码元是否为可打印 ASCII（0x20..0x7e）或 LF（0x0a）；此类字符在 UAX #29 下永不向前合并字簇。 */
function isSimpleAsciiCode(code: number): boolean {
  return code === 0x0a || (code >= 0x20 && code <= 0x7e);
}

/** 判断整段文本是否仅含可打印 ASCII 与 LF，用于跳过全缓冲 `Intl.Segmenter` 扫描。 */
function isSimpleAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (!isSimpleAsciiCode(text.charCodeAt(i))) return false;
  }
  return true;
}

function boundaries(text: string): number[] {
  return [...segmenter.segment(text)].map((part) => part.index).concat(text.length);
}

/** 将单个字簇转换为终端安全可见表示，阻断 C0/C1 与 BiDi 控制序列写屏。 */
function formatVisibleSegment(segment: string): string {
  if (segment.length === 1) {
    const code = segment.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return segment;
  }
  let out = '';
  for (const char of segment) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '\t') out += '  ';
    else if (code < 32) out += String.fromCodePoint(0x2400 + code);
    else if (code === 127) out += '␡';
    else if (
      (code >= 128 && code <= 159) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x200e ||
      code === 0x200f
    ) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += char;
    }
  }
  return out;
}

/** 普通输入的多行编辑与有界历史；只保存明确提交的聊天，不自动执行粘贴或命令。 */
export class TerminalEditor {
  private value: EditorSnapshot = { text: '', cursor: 0 };
  private history: string[] = [];
  private historyIndex = 0;
  private unfinished: EditorSnapshot | undefined;

  /** 返回独立快照，调用方修改返回值不能绕过光标的 grapheme 边界约束。 */
  snapshot(): EditorSnapshot {
    return { ...this.value };
  }

  /** 恢复普通草稿并把光标向前夹到合法字符簇边界，不用于恢复秘密值。 */
  replace(value: EditorSnapshot): void {
    const text = normalize(value.text);
    const requested = normalize(value.text.slice(0, Math.max(0, value.cursor))).length;
    if (isSimpleAscii(text)) {
      this.value = { text, cursor: Math.min(requested, text.length) };
      return;
    }
    const cursor =
      boundaries(text)
        .filter((offset) => offset <= requested)
        .at(-1) ?? 0;
    this.value = { text, cursor };
  }

  /** 插入已提交的终端文字或整个粘贴，统一换行且从不触发发送/审批。 */
  insert(text: string): void {
    const normalized = normalize(text);
    const { text: previous, cursor } = this.value;
    const next = previous.slice(0, cursor) + normalized + previous.slice(cursor);
    const target = cursor + normalized.length;
    // 可打印 ASCII 与 LF 不会向前粘连，且后继为缓冲尾或同属简单 ASCII 时绝不与后继合并为单字簇。
    if (
      isSimpleAscii(normalized) &&
      (cursor === previous.length || isSimpleAsciiCode(previous.charCodeAt(cursor)))
    ) {
      this.value = { text: next, cursor: target };
      return;
    }
    // 新输入可能把相邻码点组合为同一个字簇，光标不能停在其内部。
    this.value = {
      text: next,
      cursor: boundaries(next).find((offset) => offset >= target) ?? next.length,
    };
  }

  /** 按完整字簇左右移动，家庭 emoji、组合重音和代理对均不拆开。 */
  move(direction: -1 | 1): void {
    const { text, cursor } = this.value;
    if (direction === -1) {
      if (cursor === 0) return;
      if (isSimpleAsciiCode(text.charCodeAt(cursor - 1))) {
        this.value.cursor = cursor - 1;
        return;
      }
    } else {
      if (cursor >= text.length) return;
      if (
        isSimpleAsciiCode(text.charCodeAt(cursor)) &&
        (cursor + 1 === text.length || isSimpleAsciiCode(text.charCodeAt(cursor + 1)))
      ) {
        this.value.cursor = cursor + 1;
        return;
      }
    }
    const offsets = boundaries(text);
    const index = offsets.indexOf(cursor);
    this.value.cursor = offsets[Math.max(0, Math.min(offsets.length - 1, index + direction))];
  }

  /** 删除光标前完整字簇；处于输入开头时保持草稿。 */
  backspace(): void {
    const end = this.value.cursor;
    if (end === 0) return;
    this.move(-1);
    const nextText = this.value.text.slice(0, this.value.cursor) + this.value.text.slice(end);
    this.value.text = nextText;
    if (
      this.value.cursor === nextText.length ||
      isSimpleAsciiCode(nextText.charCodeAt(this.value.cursor))
    ) {
      return;
    }
    this.value.cursor =
      boundaries(nextText).find((offset) => offset >= this.value.cursor) ?? nextText.length;
  }

  /** 删除光标后完整字簇，不改变前面的文字和光标位置。 */
  deleteForward(): void {
    const start = this.value.cursor;
    this.move(1);
    const end = this.value.cursor;
    const nextText = this.value.text.slice(0, start) + this.value.text.slice(end);
    this.value = { text: nextText, cursor: start };
    if (start === nextText.length || isSimpleAsciiCode(nextText.charCodeAt(start))) {
      return;
    }
    this.value.cursor = boundaries(nextText).find((offset) => offset >= start) ?? nextText.length;
  }

  /** Home 移到当前逻辑行开头；不把屏幕折行误当作源文本换行。 */
  lineStart(): void {
    this.value.cursor =
      this.value.cursor === 0 ? 0 : this.value.text.lastIndexOf('\n', this.value.cursor - 1) + 1;
  }

  /** End 移到当前逻辑行结尾，保留其他行和后续草稿。 */
  lineEnd(): void {
    const end = this.value.text.indexOf('\n', this.value.cursor);
    this.value.cursor = end < 0 ? this.value.text.length : end;
  }

  /** 显式提交才加入最多 100 条普通输入历史；空白与连续重复项不增加历史。 */
  submit(): string {
    const text = this.value.text;
    if (text.trim() && this.history.at(-1) !== text) this.history.push(text);
    this.history = this.history.slice(-100);
    this.historyIndex = this.history.length;
    this.unfinished = undefined;
    this.value = { text: '', cursor: 0 };
    return text;
  }

  /** 浏览较早的已提交输入；首次浏览先保留当前未提交草稿及光标。 */
  historyPrevious(): boolean {
    if (this.historyIndex <= 0) return false;
    if (this.historyIndex === this.history.length) this.unfinished = this.snapshot();
    const text = this.history[--this.historyIndex];
    this.value = { text, cursor: text.length };
    return true;
  }

  /** 浏览较新的历史；越过最新项时恢复此前未提交草稿而非丢弃它。 */
  historyNext(): boolean {
    if (this.historyIndex >= this.history.length) return false;
    this.historyIndex++;
    if (this.historyIndex === this.history.length)
      this.value = this.unfinished ?? { text: '', cursor: 0 };
    else {
      const text = this.history[this.historyIndex];
      this.value = { text, cursor: text.length };
    }
    return true;
  }
}

/**
 * 将普通输入按宿主提供的真实终端字簇宽度换行，返回包含光标的有限行窗口。
 * 控制字符显示为控制图形，不能直接写屏；原始草稿保持完整。宽度函数必须与渲染器一致，
 * 不使用 String.length 估算中文/emoji 列宽。极窄屏容不下的单字簇仅在显示时用替代符。
 */
export function layoutEditor(
  snapshot: EditorSnapshot,
  columns: number,
  maxRows: number,
  measure: (text: string) => number,
): EditorLayout {
  const width = Math.max(1, Math.floor(columns));
  const height = Math.max(1, Math.floor(maxRows));
  const rows = [''];
  let column = 0;
  let caret = { row: 0, column: 0 };
  const pushSegment = (index: number, rawSegment: string, isAscii: boolean): void => {
    if (rawSegment === '\n') {
      if (index === snapshot.cursor) {
        caret =
          column === width ? { row: rows.length, column: 0 } : { row: rows.length - 1, column };
      }
      rows.push('');
      column = 0;
      return;
    }
    let visible = isAscii ? rawSegment : formatVisibleSegment(rawSegment);
    let cells = Math.max(0, measure(visible));
    if (cells > width) {
      visible = '�';
      cells = 1;
    }
    if (column + cells > width || column === width) {
      rows.push('');
      column = 0;
    }
    if (index === snapshot.cursor) caret = { row: rows.length - 1, column };
    rows[rows.length - 1] += visible;
    column += cells;
  };
  if (isSimpleAscii(snapshot.text)) {
    for (let i = 0; i < snapshot.text.length; i++) {
      pushSegment(i, snapshot.text[i]!, true);
    }
  } else {
    for (const part of segmenter.segment(snapshot.text)) {
      pushSegment(part.index, part.segment, false);
    }
  }
  if (snapshot.cursor >= snapshot.text.length) {
    caret = column === width ? { row: rows.length, column: 0 } : { row: rows.length - 1, column };
  }
  if (caret.row >= rows.length) rows.push('');
  const firstRow = Math.max(0, Math.min(caret.row - height + 1, rows.length - height));
  return {
    lines: rows.slice(firstRow, firstRow + height),
    cursor: { row: caret.row - firstRow, column: caret.column },
    firstRow,
    totalRows: rows.length,
  };
}
