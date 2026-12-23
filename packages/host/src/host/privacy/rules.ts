/** 隐私脱敏规则大类。 */
export type PrivacyRuleCategory = 'secrets' | 'pii' | 'custom';

/** 用户自定义脱敏正则规则。 */
export interface PrivacyCustomRule {
  readonly id: string;
  readonly kind: string;
  readonly pattern: string;
  readonly flags?: string;
}

/**
 * 发往模型前的本地透明隐私脱敏配置（仅允许在全局用户设置生效，项目级配置不可关闭或弱化）。
 */
export interface PrivacyRedactionConfig {
  /** 是否启用透明脱敏；默认关闭，一键开启即启用内置 secrets + pii 规则。 */
  readonly enabled: boolean;
  /** 是否脱敏密钥/私钥/连接串密码/JWT（开启隐私脱敏时默认 true）。 */
  readonly secrets?: boolean;
  /** 是否脱敏个人敏感信息（手机号/身份证/银行卡/邮箱/内网 IP，默认 true）。 */
  readonly pii?: boolean;
  /** 用户自定义敏感词列表（项目代号、客户名、内部域名等）。 */
  readonly customWords?: readonly string[];
  /** 自定义敏感词是否忽略大小写（默认 false）。 */
  readonly wordsAnyCase?: boolean;
  /** 自定义敏感词是否仅按整词边界匹配（默认 false）。 */
  readonly wordsWhole?: boolean;
  /** 用户自定义正则规则（受长度与复杂度护栏校验）。 */
  readonly customRules?: readonly PrivacyCustomRule[];
  /** 显式信任免脱敏的厂商分组键（如 `ollama`）。 */
  readonly unredactedProviders?: readonly string[];
  /** 开启脱敏时是否允许 Vision Bridge 将原始图片发送给外部视觉模型（默认 false，防止截图泄密）。 */
  readonly allowRawImagesToVision?: boolean;
}

/** 单次文本扫描命中的敏感片段区间。 */
export interface PrivacyMatch {
  readonly start: number;
  readonly end: number;
  readonly value: string;
  readonly kind: string;
  readonly category: PrivacyRuleCategory;
}

interface BuiltinRule {
  readonly kind: string;
  readonly category: Exclude<PrivacyRuleCategory, 'custom'>;
  readonly regex: RegExp;
  /** 捕获组序号；缺省取整个匹配 `match[0]`。 */
  readonly group?: number;
  /** 可选二次校验器（如身份证校验位、Luhn 银行卡校验），大幅压低误报率。 */
  readonly verify?: (value: string) => boolean;
}

/** 中国大陆 18 位公民身份号码校验位核验。 */
function verifyCnIdCard(value: string): boolean {
  if (
    !/^[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]$/.test(value)
  ) {
    return false;
  }
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const codes = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    sum += Number(value[i]) * weights[i]!;
  }
  return codes[sum % 11] === value[17]!.toUpperCase();
}

/** Luhn 算法校验 13–19 位银行卡号。 */
function verifyLuhnCard(value: string): boolean {
  const digits = value.replace(/[\s-]/g, '');
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const BUILTIN_RULES: readonly BuiltinRule[] = [
  // ── Secrets ──
  {
    kind: 'PEM_KEY',
    category: 'secrets',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    kind: 'API_KEY',
    category: 'secrets',
    regex:
      /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{16,}|xapp-[0-9]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{35})\b/g,
  },
  {
    kind: 'JWT',
    category: 'secrets',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    kind: 'CONN_PASS',
    category: 'secrets',
    regex:
      /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?|mssql):\/\/[^:\s/@]*:([^@\s/]{4,})@/gi,
    group: 1,
  },
  {
    kind: 'ENV_SECRET',
    category: 'secrets',
    regex:
      /(?:\b|_)(?:API_KEY|API_SECRET|ACCESS_TOKEN|SECRET_KEY|PRIVATE_KEY|DB_PASSWORD|DATABASE_PASSWORD|APP_SECRET|CLIENT_SECRET)\s*[:=]\s*['"]?([^\s'"`]{8,})['"]?/gi,
    group: 1,
  },
  // ── PII ──
  {
    kind: 'EMAIL',
    category: 'pii',
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    kind: 'CN_PHONE',
    category: 'pii',
    regex: /(?<!\d)(?:\+?86[- ]?)?(1[3-9]\d{9})(?!\d)/g,
    group: 1,
  },
  {
    kind: 'CN_ID',
    category: 'pii',
    regex:
      /(?<!\d)([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?!\d)/g,
    group: 1,
    verify: verifyCnIdCard,
  },
  {
    kind: 'BANK_CARD',
    category: 'pii',
    regex: /(?<!\d)(\d{4}[ -]?\d{4}[ -]?\d{4}[ -]?\d{4,7})(?!\d)/g,
    group: 1,
    verify: verifyLuhnCard,
  },
  {
    kind: 'PRIVATE_IP',
    category: 'pii',
    regex:
      /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
  },
];

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasUnsafeBacktrackingPattern(pattern: string): boolean {
  let inCharClass = false;
  const groupStack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (!inCharClass && next !== undefined) {
        // 拒绝反向引用（\1-\9 或 \k<name>），避免非正则指数回溯
        if ((next >= '1' && next <= '9') || next === 'k') {
          return true;
        }
      }
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === '|') {
      const top = groupStack[groupStack.length - 1];
      if (top) top.hasAlternation = true;
      continue;
    }
    if (ch === ')') {
      const closed = groupStack.pop();
      if (!closed) continue;
      const next = pattern[i + 1];
      const isQuantified = next === '+' || next === '*' || next === '{';
      if (isQuantified && (closed.hasQuantifier || closed.hasAlternation)) {
        return true;
      }
      const parent = groupStack[groupStack.length - 1];
      if (parent) {
        if (closed.hasQuantifier || isQuantified || next === '?') {
          parent.hasQuantifier = true;
        }
        if (closed.hasAlternation) {
          parent.hasAlternation = true;
        }
      }
      continue;
    }
    if (ch === '+' || ch === '*' || ch === '?' || ch === '{') {
      // 跳过 (? 开头分组修饰符（如 (?: / (?= / (?<= / (?<name>），避免误判为量词
      if (ch === '?' && i > 0 && pattern[i - 1] === '(') {
        continue;
      }
      const top = groupStack[groupStack.length - 1];
      if (top) top.hasQuantifier = true;
    }
  }
  return false;
}

/** 校验并编译用户自定义正则规则；拒绝过长或明显嵌套量词/指数回溯模式以防 ReDoS。 */
export function compileCustomRule(rule: PrivacyCustomRule): RegExp {
  const pattern = rule.pattern.trim();
  if (!pattern || pattern.length > 256) {
    throw new Error(`自定义脱敏规则 '${rule.id}' 模式为空或超过 256 字符上限`);
  }
  // 基于词法栈拦截任意带内部量词或分支交替的重复分组（如 (a+b?)+、([a-z]+_?)+、(a|aa)+）及反向引用
  if (hasUnsafeBacktrackingPattern(pattern)) {
    throw new Error(`自定义脱敏规则 '${rule.id}' 包含高风险嵌套量词或回溯模式，已拒绝加载`);
  }
  const safeFlags = (rule.flags ?? '').replace(/[^imu]/g, '');
  return new RegExp(pattern, `g${safeFlags}`);
}

/**
 * 扫描文本中命中隐私脱敏配置的所有不重叠区间（按起始位置排序，冲突时优先保留更长匹配）。
 */
export function scanPrivacyMatches(
  text: string,
  config: PrivacyRedactionConfig,
  deadlineMs?: number,
): PrivacyMatch[] {
  if (!text) return [];
  const rawMatches: PrivacyMatch[] = [];
  const enableSecrets = config.secrets !== false;
  const enablePii = config.pii !== false;

  const checkDeadline = () => {
    if (deadlineMs !== undefined && Date.now() > deadlineMs) {
      throw new Error('隐私脱敏扫描超时（fail-closed）');
    }
  };

  for (const rule of BUILTIN_RULES) {
    if (rule.category === 'secrets' && !enableSecrets) continue;
    if (rule.category === 'pii' && !enablePii) continue;
    checkDeadline();

    const flagsWithIndices =
      rule.group && !rule.regex.flags.includes('d') ? `${rule.regex.flags}d` : rule.regex.flags;
    const regex = new RegExp(rule.regex.source, flagsWithIndices);
    for (let match = regex.exec(text); match !== null; match = regex.exec(text)) {
      checkDeadline();
      const full = match[0];
      if (!full) {
        regex.lastIndex++;
        continue;
      }
      const value = rule.group ? match[rule.group] : full;
      if (!value) continue;
      // 跳过已经生成的 Kapibala 占位符，防止二次脱敏
      if (value.startsWith('{{KPBL_') && value.endsWith('}}')) continue;
      if (rule.verify && !rule.verify(value)) continue;
      const groupIndices = rule.group ? match.indices?.[rule.group] : undefined;
      const start =
        groupIndices !== undefined
          ? groupIndices[0]
          : match.index + Math.max(0, rule.group ? full.lastIndexOf(value) : 0);
      rawMatches.push({
        start,
        end: start + value.length,
        value,
        kind: rule.kind,
        category: rule.category,
      });
    }
  }

  // 自定义敏感词
  if (config.customWords && config.customWords.length > 0) {
    const flags = config.wordsAnyCase ? 'gi' : 'g';
    for (const word of config.customWords) {
      const trimmed = word.trim();
      if (!trimmed) continue;
      checkDeadline();
      const escaped = escapeRegex(trimmed);
      const source = config.wordsWhole
        ? `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`
        : escaped;
      const regex = new RegExp(source, `${flags}u`);
      for (let match = regex.exec(text); match !== null; match = regex.exec(text)) {
        checkDeadline();
        rawMatches.push({
          start: match.index,
          end: match.index + match[0].length,
          value: match[0],
          kind: 'WORD',
          category: 'custom',
        });
      }
    }
  }

  // 自定义正则规则
  if (config.customRules && config.customRules.length > 0) {
    for (const rule of config.customRules) {
      checkDeadline();
      const regex = compileCustomRule(rule);
      const kind =
        rule.kind
          .replace(/[^A-Z0-9_]/gi, '_')
          .toUpperCase()
          .slice(0, 16) || 'CUSTOM';
      for (let match = regex.exec(text); match !== null; match = regex.exec(text)) {
        checkDeadline();
        if (!match[0]) {
          regex.lastIndex++;
          continue;
        }
        rawMatches.push({
          start: match.index,
          end: match.index + match[0].length,
          value: match[0],
          kind,
          category: 'custom',
        });
      }
    }
  }

  if (rawMatches.length <= 1) return rawMatches;

  // 按起点升序、长度降序合并重叠区间，防止前缀自定义词吞掉后半段密钥/PII 导致明文泄漏
  const categoryPriority: Record<PrivacyRuleCategory, number> = {
    secrets: 3,
    pii: 2,
    custom: 1,
  };
  rawMatches.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: PrivacyMatch[] = [];
  for (const item of rawMatches) {
    const prev = merged[merged.length - 1];
    if (!prev || item.start >= prev.end) {
      merged.push({ ...item });
      continue;
    }
    if (item.end > prev.end) {
      const preferItem = categoryPriority[item.category] > categoryPriority[prev.category];
      merged[merged.length - 1] = {
        start: prev.start,
        end: item.end,
        value: text.slice(prev.start, item.end),
        kind: preferItem ? item.kind : prev.kind,
        category: preferItem ? item.category : prev.category,
      };
    } else if (categoryPriority[item.category] > categoryPriority[prev.category]) {
      merged[merged.length - 1] = {
        ...prev,
        kind: item.kind,
        category: item.category,
      };
    }
  }
  return merged;
}
