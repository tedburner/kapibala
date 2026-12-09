/** 带原始字符跨度与引号标记的词元，供需要保留原始尾串切片或区分字面量标志的命令解析器复用。 */
export interface QuotedTokenSpan {
  readonly value: string;
  readonly start: number;
  readonly end: number;
  readonly quoted: boolean;
}

/**
 * 纯词法引号分词结果（零 shell 求值，不展开环境变量或反引号）。
 */
export interface TokenizedQuotedArgs {
  readonly tokens: string[];
  readonly spans: QuotedTokenSpan[];
  readonly unclosedQuote: boolean;
}

/**
 * 按空白切分并支持单/双引号包裹的纯词法扫描器；保留每个词元的源跨度与是否包含引号，
 * 以便调用方安全区分 `--flag` 选项与受引号保护的字面量（如 `"--foo"`、`C:\Program Files\...`）。
 */
export function scanQuotedTokenSpans(raw: string): {
  spans: QuotedTokenSpan[];
  unclosedQuote: boolean;
} {
  const spans: QuotedTokenSpan[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let sawQuoteInToken = false;
  let tokenStart = -1;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (tokenStart < 0) tokenStart = i;
      quote = ch;
      sawQuoteInToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0 || sawQuoteInToken) {
        spans.push({
          value: current,
          start: tokenStart,
          end: i,
          quoted: sawQuoteInToken,
        });
        current = '';
        sawQuoteInToken = false;
        tokenStart = -1;
      }
      continue;
    }
    if (tokenStart < 0) tokenStart = i;
    current += ch;
  }
  if (current.length > 0 || sawQuoteInToken) {
    spans.push({
      value: current,
      start: tokenStart < 0 ? 0 : tokenStart,
      end: raw.length,
      quoted: sawQuoteInToken,
    });
  }
  return { spans, unclosedQuote: quote !== null };
}

/**
 * 统一斜杠命令参数分词入口：同时返回扁平字符串数组、带引号标记的词元跨度及未闭合引号状态。
 */
export function tokenizeQuotedArgs(raw: string): TokenizedQuotedArgs {
  const { spans, unclosedQuote } = scanQuotedTokenSpans(raw);
  return {
    tokens: spans.map((item) => item.value),
    spans,
    unclosedQuote,
  };
}

/**
 * 将原始命令参数按首个空白拆分为首词（`head`）与剩余尾串（`tail`）；
 * 保留尾串内部原有空格与引号结构，适用于子命令加自由文本场景。
 */
export function splitHeadTail(raw: string): { head: string; tail: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { head: '', tail: '' };
  const ws = trimmed.search(/\s/);
  if (ws < 0) return { head: trimmed, tail: '' };
  return {
    head: trimmed.slice(0, ws),
    tail: trimmed.slice(ws + 1).trim(),
  };
}
