/**
 * 命令面板检索打分：把 `@` 文件补全已验证的「前缀优先」分层思路推广到会话、设置与动作条目。
 * 只在渲染层做纯字符串计算，不引入第三方模糊搜索库；分值必须可解释，否则用户无法预期首条结果。
 */

/** 命令面板候选的最小可检索字段；`label` / `subtitle` 为主字段，`group` / `keywords` 为降级字段。 */
export interface CommandSearchFields {
  readonly label: string;
  readonly subtitle?: string;
  readonly group?: string;
  readonly keywords?: string;
}

/** 参与过滤排序的候选；`prefiltered` 表示该条已由宿主检索命中，本地不再因无匹配而丢弃。 */
export interface RankableCommand extends CommandSearchFields {
  readonly prefiltered?: boolean;
}

/** 词首分隔符集合：英文按空白与常见连接符识别词首，中文无空格分词，退化为字符级比较。 */
const WORD_SEPARATORS = new Set([
  ' ',
  '\t',
  '\n',
  '-',
  '_',
  '/',
  '\\',
  '.',
  ':',
  '·',
  '，',
  '。',
  '、',
  '（',
  '）',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '|',
]);

/** 降级字段命中时的固定加价，保证「label 命中」永远排在「仅 keywords 命中」之前。 */
const FALLBACK_PENALTY = 200;

/** 服务端已筛条目在本地无命中时的兜底分，仅用于排到所有命中项之后。 */
const PREFILTERED_SCORE = Number.MAX_SAFE_INTEGER;

/**
 * 判断 `index` 是否为词首；`index <= 0` 视为词首。
 * 中文相邻字符之间不算词首，因此「常规」里的「置」不会被当成独立词。
 */
function isWordStart(text: string, index: number): boolean {
  if (index <= 0) return true;
  const previous = text[index - 1];
  return previous !== undefined && WORD_SEPARATORS.has(previous);
}

/**
 * 对单个查询词打分，数值越小越优先；未命中返回 `null`。
 * 分层：全等 0 / 前缀 10 / 词首 20 / 子串 30 / 子序列 40 + 跳跃惩罚（上限 +40）。
 * 子序列是兜底而非主路径：跳跃越多分越高，避免「随便几个字散落命中」挤掉真正的子串命中。
 */
function scoreToken(token: string, text: string): number | null {
  if (text === '') return null;
  if (text === token) return 0;
  if (text.startsWith(token)) return 10;

  let at = text.indexOf(token);
  while (at >= 0) {
    if (isWordStart(text, at)) return 20;
    at = text.indexOf(token, at + 1);
  }
  if (text.includes(token)) return 30;

  let cursor = 0;
  let gaps = 0;
  for (const char of token) {
    const found = text.indexOf(char, cursor);
    if (found < 0) return null;
    gaps += found - cursor;
    cursor = found + 1;
  }
  return 40 + Math.min(gaps, 40);
}

/**
 * 对一条候选打分：多词查询按空白拆开，全部命中才返回分值，任一词落空返回 `null`。
 * 主字段（label/subtitle）与降级字段分开计算，降级命中统一加固定惩罚，
 * 因此「模型设置」这类标题命中永远优先于只在 keywords 里写了「模型」的条目。
 */
export function scoreCommandMatch(fields: CommandSearchFields, query: string): number | null {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 0;

  const primary = [fields.label, fields.subtitle ?? ''].filter(Boolean).join('\n').toLowerCase();
  const secondary = [fields.group ?? '', fields.keywords ?? '']
    .filter(Boolean)
    .join('\n')
    .toLowerCase();

  let total = 0;
  for (const token of tokens) {
    const hit = scoreToken(token, primary);
    if (hit !== null) {
      total += hit;
      continue;
    }
    const fallback = scoreToken(token, secondary);
    if (fallback === null) return null;
    total += fallback + FALLBACK_PENALTY;
  }
  return total;
}

/**
 * 过滤并按分值稳定排序；同分保持原始顺序，分组顺序随组内最佳条目自然上浮。
 * 空查询原样返回（不重排、不消耗 CPU）；
 * `prefiltered` 条目即使本地无命中也会保留并垫底——服务端可能按语义命中，
 * 本地再筛一遍等于否定检索结果。
 */
export function rankCommandMatches<T extends RankableCommand>(
  items: readonly T[],
  query: string,
): readonly T[] {
  if (query.trim() === '') return items;

  const scored: Array<{ item: T; score: number; index: number }> = [];
  items.forEach((item, index) => {
    const score = scoreCommandMatch(item, query);
    if (score !== null) {
      scored.push({ item, score, index });
      return;
    }
    if (item.prefiltered) {
      scored.push({ item, score: PREFILTERED_SCORE, index });
    }
  });

  scored.sort((left, right) => left.score - right.score || left.index - right.index);
  return scored.map((entry) => entry.item);
}
