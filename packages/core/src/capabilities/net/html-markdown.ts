const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

/**
 * 解码常见命名 HTML 实体与十进制/十六进制数值字符引用（零外部依赖）。
 * 非法代理对或越界码点原样保留，防止异常数值引用抛出 `RangeError`。
 */
export function decodeHtmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(
    /&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z][a-zA-Z0-9]{1,15});/g,
    (full, body: string) => {
      if (body.startsWith('#x') || body.startsWith('#X')) {
        const code = Number.parseInt(body.slice(2), 16);
        if (code === 160) return ' ';
        if (code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
          return String.fromCodePoint(code);
        }
        return full;
      }
      if (body.startsWith('#')) {
        const code = Number.parseInt(body.slice(1), 10);
        if (code === 160) return ' ';
        if (code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
          return String.fromCodePoint(code);
        }
        return full;
      }
      const mapped = NAMED_ENTITIES[body.toLowerCase()];
      return mapped ?? full;
    },
  );
}

const IGNORED_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'svg',
  'head',
]);

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** 按属性名缓存正则，避免解析大型 HTML 文档时在每个标签上重复编译 `new RegExp`。 */
const ATTRIBUTE_REGEX_CACHE = new Map<string, RegExp>();

function extractAttribute(attrSource: string, name: string): string | undefined {
  let regex = ATTRIBUTE_REGEX_CACHE.get(name);
  if (!regex) {
    regex = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, 'i');
    ATTRIBUTE_REGEX_CACHE.set(name, regex);
  }
  const match = regex.exec(attrSource);
  if (!match) return undefined;
  return decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? '').trim();
}

function collapseInlineSpaces(text: string): string {
  return text.replace(/[\t\r\n ]+/g, ' ');
}

/**
 * 线性引号感知标签结束扫描器：跳过单/双引号属性值内部出现的 `>`，避免如
 * `<a title="a > b" href="...">` 被提前截断并泄漏后半段属性文本。
 */
function findTagEnd(html: string, ltIndex: number): number {
  let quote: '"' | "'" | null = null;
  for (let idx = ltIndex + 1; idx < html.length; idx++) {
    const ch = html[idx]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return idx;
    }
  }
  return -1;
}

/** 原始文本标签（HTML5 语义下不可嵌套，内部字符串可能出现同类字面开标签）。 */
const RAW_TEXT_IGNORED_TAGS = new Set(['script', 'style']);

/**
 * 零外部依赖的单遍状态机 HTML → 紧凑 Markdown 转换器（019 §4.2）。
 *
 * 边界与保证：
 * - 完整剥除 `script`、`style`、`noscript`、`template`、`iframe`、`svg`、`head` 子树（含嵌套 `<svg>` / `<template>` 等深度追踪）及 `<!-- ... -->` 注释，防止脚本噪声与隐藏样式污染上下文；
 * - 线性扫描无回溯正则灾难（ReDoS 免疫），引号感知标签扫描防属性值内 `>` 截断，结构化还原 `h1`–`h6`、`p`、`br`、`ul`/`ol`/`li`、`pre`/`code`、`a`、`blockquote` 及支持省略闭合标签的 `table`；
 * - 折叠冗余连续空行，输出适合直接送入模型阅读的干净 Markdown。
 */
export function htmlToMarkdown(html: string): string {
  if (!html) return '';

  const outChunks: string[] = [];
  let outLen = 0;
  let i = 0;
  const len = html.length;

  let ignoredTag: string | null = null;
  let ignoredDepth = 0;
  let preDepth = 0;
  let codeDepth = 0;
  let preCodeOpened = false;
  let blockquoteDepth = 0;
  const listStack: Array<{ ordered: boolean; index: number }> = [];
  const linkStack: Array<{ href: string; startLen: number }> = [];

  // 表格状态
  let inTable = false;
  let tableRows: Array<{ cells: string[]; hasHeader: boolean }> = [];
  let currentRow: { cells: string[]; hasHeader: boolean } | null = null;
  let inCell = false;
  let cellBuffer = '';

  const pushOut = (chunk: string) => {
    if (!chunk) return;
    outChunks.push(chunk);
    outLen += chunk.length;
  };

  const outEndsWith = (suffix: string): boolean => {
    if (outLen < suffix.length) return false;
    let remaining = suffix.length;
    let chunkIdx = outChunks.length - 1;
    while (remaining > 0 && chunkIdx >= 0) {
      const chunk = outChunks[chunkIdx]!;
      const take = Math.min(remaining, chunk.length);
      const chunkStart = chunk.length - take;
      const suffixStart = remaining - take;
      for (let k = 0; k < take; k++) {
        if (chunk.charCodeAt(chunkStart + k) !== suffix.charCodeAt(suffixStart + k)) {
          return false;
        }
      }
      remaining -= take;
      chunkIdx -= 1;
    }
    return remaining === 0;
  };

  const trimTrailingOutSpaces = () => {
    while (outChunks.length > 0) {
      const last = outChunks[outChunks.length - 1]!;
      let end = last.length;
      while (end > 0) {
        const ch = last.charCodeAt(end - 1);
        if (ch !== 0x20 && ch !== 0x09) break;
        end -= 1;
      }
      if (end === last.length) break;
      outLen -= last.length - end;
      if (end === 0) {
        outChunks.pop();
      } else {
        outChunks[outChunks.length - 1] = last.slice(0, end);
        break;
      }
    }
  };

  const flushCell = () => {
    if (!inCell) return;
    inCell = false;
    if (currentRow) {
      currentRow.cells.push(collapseInlineSpaces(cellBuffer).trim());
    }
    cellBuffer = '';
  };

  const flushRow = () => {
    flushCell();
    if (currentRow) {
      if (currentRow.cells.length > 0) tableRows.push(currentRow);
      currentRow = null;
    }
  };

  const writeRaw = (chunk: string) => {
    if (!chunk) return;
    if (inCell) {
      cellBuffer += chunk;
    } else {
      pushOut(chunk);
    }
  };

  const ensureNewline = (count: 1 | 2 = 1) => {
    if (inCell) {
      if (cellBuffer && !cellBuffer.endsWith(' ')) cellBuffer += ' ';
      return;
    }
    if (outLen === 0) return;
    trimTrailingOutSpaces();
    if (outLen === 0) return;
    if (count === 2) {
      if (outEndsWith('\n\n')) return;
      if (outEndsWith('\n')) pushOut('\n');
      else pushOut('\n\n');
    } else if (!outEndsWith('\n')) {
      pushOut('\n');
    }
  };

  const flushTable = () => {
    if (tableRows.length === 0) return;
    const colCount = Math.max(0, ...tableRows.map((r) => r.cells.length));
    if (colCount === 0) {
      tableRows = [];
      return;
    }
    const lines: string[] = [];
    tableRows.forEach((row, idx) => {
      const normalized = Array.from({ length: colCount }, (_, c) =>
        (row.cells[c] ?? '').replace(/\|/g, '\\|').trim(),
      );
      lines.push(`| ${normalized.join(' | ')} |`);
      if (idx === 0) {
        lines.push(`| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`);
      }
    });
    tableRows = [];
    ensureNewline(2);
    pushOut(`${lines.join('\n')}\n\n`);
  };

  while (i < len) {
    // 正在跳过 script / style / svg / template 等子树时，按深度追踪匹配的开合标签
    if (ignoredTag !== null) {
      if (RAW_TEXT_IGNORED_TAGS.has(ignoredTag)) {
        const closeIdx = html.indexOf('</', i);
        if (closeIdx < 0) break;
        const afterSlash = html.slice(closeIdx + 2);
        const closeMatch = afterSlash.match(/^([A-Za-z][A-Za-z0-9:-]*)(?=[\s/>])/);
        if (closeMatch && closeMatch[1]!.toLowerCase() === ignoredTag) {
          const gtIdx = html.indexOf('>', closeIdx + 2 + closeMatch[1]!.length);
          if (gtIdx < 0) break;
          i = gtIdx + 1;
          ignoredTag = null;
          ignoredDepth = 0;
        } else {
          // 原始脚本/样式内字面量可能含 `</div`（无 `>`），只推进过 `</` 避免越过真实的 `</script>`
          i = closeIdx + 2;
        }
        continue;
      }

      const nextLt = html.indexOf('<', i);
      if (nextLt < 0) break;
      if (html.startsWith('<!--', nextLt)) {
        const endComment = html.indexOf('-->', nextLt + 4);
        i = endComment < 0 ? len : endComment + 3;
        continue;
      }
      if (html.startsWith('</', nextLt)) {
        const afterSlash = html.slice(nextLt + 2);
        const closeMatch = afterSlash.match(/^([A-Za-z][A-Za-z0-9:-]*)(?=[\s/>])/);
        if (!closeMatch) {
          i = nextLt + 2;
          continue;
        }
        const gtIdx = html.indexOf('>', nextLt + 2 + closeMatch[1]!.length);
        if (gtIdx < 0) break;
        const closeName = closeMatch[1]!.toLowerCase();
        i = gtIdx + 1;
        if (closeName === ignoredTag) {
          ignoredDepth -= 1;
          if (ignoredDepth <= 0) {
            ignoredTag = null;
            ignoredDepth = 0;
          }
        }
        continue;
      }
      const gtIdx = findTagEnd(html, nextLt);
      if (gtIdx < 0) break;
      const inner = html.slice(nextLt + 1, gtIdx).trim();
      i = gtIdx + 1;
      if (inner && !inner.endsWith('/')) {
        const sp = inner.search(/\s/);
        const openName = (sp < 0 ? inner : inner.slice(0, sp)).toLowerCase();
        if (openName === ignoredTag) {
          ignoredDepth += 1;
        }
      }
      continue;
    }

    const lt = html.indexOf('<', i);
    if (lt < 0) {
      const tail = decodeHtmlEntities(html.slice(i));
      writeRaw(preDepth > 0 ? tail : collapseInlineSpaces(tail));
      break;
    }

    if (lt > i) {
      const rawText = decodeHtmlEntities(html.slice(i, lt));
      if (preDepth > 0) {
        writeRaw(rawText);
      } else {
        const collapsed = collapseInlineSpaces(rawText);
        if (collapsed.trim() || (outLen > 0 && !outEndsWith('\n') && !outEndsWith(' '))) {
          writeRaw(collapsed);
        }
      }
    }

    // HTML 注释 <!-- ... -->
    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4);
      i = endComment < 0 ? len : endComment + 3;
      continue;
    }

    // <!DOCTYPE ...> 或 <![CDATA[ ... ]]>
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const gt = html.indexOf('>', lt + 2);
      i = gt < 0 ? len : gt + 1;
      continue;
    }

    const gt = findTagEnd(html, lt);
    if (gt < 0) {
      writeRaw(decodeHtmlEntities(html.slice(lt)));
      break;
    }

    const insideTag = html.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!insideTag) continue;

    const isClosing = insideTag.startsWith('/');
    const selfClosing = !isClosing && insideTag.endsWith('/');
    const cleanInside = isClosing
      ? insideTag.slice(1).trim()
      : selfClosing
        ? insideTag.slice(0, -1).trim()
        : insideTag;
    const spaceIdx = cleanInside.search(/\s/);
    const tagName = (spaceIdx < 0 ? cleanInside : cleanInside.slice(0, spaceIdx)).toLowerCase();
    const attrPart = spaceIdx < 0 ? '' : cleanInside.slice(spaceIdx + 1);

    if (!tagName) continue;

    if (!isClosing && IGNORED_SUBTREE_TAGS.has(tagName)) {
      if (!selfClosing && !VOID_TAGS.has(tagName)) {
        ignoredTag = tagName;
        ignoredDepth = 1;
      }
      continue;
    }

    if (/^h[1-6]$/.test(tagName)) {
      const level = Number(tagName[1]);
      if (!isClosing) {
        ensureNewline(2);
        writeRaw(`${'#'.repeat(level)} `);
      } else {
        ensureNewline(2);
      }
      continue;
    }

    switch (tagName) {
      case 'p':
      case 'div':
      case 'section':
      case 'article':
      case 'main':
      case 'header':
      case 'footer':
        ensureNewline(tagName === 'p' ? 2 : 1);
        break;
      case 'br':
        if (!isClosing) {
          if (inCell) cellBuffer += ' ';
          else pushOut('\n');
        }
        break;
      case 'hr':
        if (!isClosing) {
          ensureNewline(2);
          writeRaw('---\n\n');
        }
        break;
      case 'strong':
      case 'b':
        writeRaw('**');
        break;
      case 'em':
      case 'i':
        writeRaw('*');
        break;
      case 'pre':
        if (!isClosing) {
          ensureNewline(2);
          preDepth += 1;
          preCodeOpened = true;
          writeRaw('```\n');
        } else {
          preDepth = Math.max(0, preDepth - 1);
          if (preDepth === 0 && preCodeOpened) {
            preCodeOpened = false;
            if (!outEndsWith('\n')) pushOut('\n');
            writeRaw('```\n\n');
          }
        }
        break;
      case 'code':
        if (preDepth > 0) {
          // 已在 <pre> 代码围栏内，不再叠加行内反引号
          break;
        }
        if (!isClosing) {
          codeDepth += 1;
          writeRaw('`');
        } else if (codeDepth > 0) {
          codeDepth -= 1;
          writeRaw('`');
        }
        break;
      case 'blockquote':
        if (!isClosing) {
          blockquoteDepth += 1;
          ensureNewline(2);
          writeRaw(`${'> '.repeat(blockquoteDepth)}`);
        } else {
          blockquoteDepth = Math.max(0, blockquoteDepth - 1);
          ensureNewline(2);
        }
        break;
      case 'ul':
        if (!isClosing) {
          ensureNewline(listStack.length === 0 ? 2 : 1);
          listStack.push({ ordered: false, index: 0 });
        } else {
          listStack.pop();
          ensureNewline(listStack.length === 0 ? 2 : 1);
        }
        break;
      case 'ol':
        if (!isClosing) {
          ensureNewline(listStack.length === 0 ? 2 : 1);
          listStack.push({ ordered: true, index: 0 });
        } else {
          listStack.pop();
          ensureNewline(listStack.length === 0 ? 2 : 1);
        }
        break;
      case 'li':
        if (!isClosing) {
          ensureNewline(1);
          const top = listStack.at(-1);
          const indent = '  '.repeat(Math.max(0, listStack.length - 1));
          if (top?.ordered) {
            top.index += 1;
            writeRaw(`${indent}${top.index}. `);
          } else {
            writeRaw(`${indent}- `);
          }
        } else {
          ensureNewline(1);
        }
        break;
      case 'a':
        if (!isClosing) {
          const href = extractAttribute(attrPart, 'href') ?? '';
          linkStack.push({ href, startLen: inCell ? cellBuffer.length : outLen });
          writeRaw('[');
        } else {
          const openLink = linkStack.pop();
          if (openLink) {
            const safeHref =
              openLink.href && !/^\s*javascript:/i.test(openLink.href) ? openLink.href : '';
            writeRaw(safeHref ? `](${safeHref})` : ']');
          }
        }
        break;
      case 'table':
        if (!isClosing) {
          if (inTable) {
            flushRow();
            flushTable();
          }
          inTable = true;
          tableRows = [];
          currentRow = null;
          inCell = false;
          cellBuffer = '';
        } else if (inTable) {
          flushRow();
          inTable = false;
          flushTable();
        }
        break;
      case 'tr':
        if (inTable) {
          if (!isClosing) {
            flushRow();
            currentRow = { cells: [], hasHeader: false };
          } else {
            flushRow();
          }
        }
        break;
      case 'th':
      case 'td':
        if (inTable) {
          if (!isClosing) {
            flushCell();
            if (!currentRow) currentRow = { cells: [], hasHeader: false };
            inCell = true;
            cellBuffer = '';
            if (tagName === 'th') currentRow.hasHeader = true;
          } else {
            flushCell();
          }
        }
        break;
      default:
        break;
    }
  }

  if (inTable) {
    flushRow();
    inTable = false;
    flushTable();
  }

  return outChunks
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 将 HTML 剥离脚本/样式与标签后转换为紧凑纯文本（供 `web_fetch(format: 'text')` 使用）。
 */
export function htmlToPlainText(html: string): string {
  const md = htmlToMarkdown(html);
  return md
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/^```\n?|\n?```$/g, ''))
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .trim();
}
