import path from 'node:path';
import { splitSegments, splitWords } from '../shell/command-class.js';
import { normalizeWorkspacePathIdentity } from './escape-paths.js';

/** Shell 规则禁止出现的组合、后台并发、子 shell 分组、重定向或命令/变量替换元字符。 */
export const SHELL_COMPOUND_METACHAR_RE = /[&;|`<>\r\n$(){}]/;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const WORKSPACE_GLOB_CACHE_LIMIT = 512;
const workspaceGlobCache = new Map<string, RegExp>();

/**
 * 将受控工作区路径 glob（支持双星号递归与单段 `*`/`?`）编译为完整锚定正则；规则统一按 `/` 分隔以兼容跨平台仓库规则。
 *
 * 前置约束与安全边界：
 * - 调用方传入的 `pattern` 应为工作区相对模式；本函数会先归一路径分隔符并折叠连续递归通配段，避免多重 `**` 触发回溯型 ReDoS；
 * - 编译结果缓存在有界 `Map`（上限 512 条，FIFO 淘汰）中，防止高频权限求值重复编译正则或造成无界内存增长。
 */
export function compileWorkspaceGlob(pattern: string): RegExp {
  const cleaned = normalizeWorkspacePathIdentity(pattern.replace(/\\/g, '/'))
    .replace(/\*{2,}/g, '**')
    .replace(/(?:\*\*\/)+/g, '**/')
    .replace(/(?:\*\*\/)+\*\*$/g, '**');
  const cacheKey = `${process.platform === 'win32' ? 'i' : 's'}:${cleaned}`;
  const cached = workspaceGlobCache.get(cacheKey);
  if (cached) return cached;

  let regexSource = '^';
  for (let i = 0; i < cleaned.length; ) {
    if (cleaned[i] === '*' && cleaned[i + 1] === '*') {
      if (cleaned[i + 2] === '/') {
        regexSource += '(?:.*/)?';
        i += 3;
      } else {
        regexSource += '.*';
        i += 2;
      }
    } else if (cleaned[i] === '*') {
      regexSource += '[^/]*';
      i += 1;
    } else if (cleaned[i] === '?') {
      regexSource += '[^/]';
      i += 1;
    } else {
      regexSource += escapeRegExp(cleaned[i]!);
      i += 1;
    }
  }
  regexSource += '$';
  const compiled = new RegExp(regexSource, process.platform === 'win32' ? 'i' : '');
  if (workspaceGlobCache.size >= WORKSPACE_GLOB_CACHE_LIMIT) {
    const oldest = workspaceGlobCache.keys().next().value;
    if (oldest !== undefined) workspaceGlobCache.delete(oldest);
  }
  workspaceGlobCache.set(cacheKey, compiled);
  return compiled;
}

/**
 * 校验命令是否为不含复合元字符、子 shell 或变量展开的单一干净命令片段。
 *
 * 失败边界：任何解析失败（如未闭合引号）、多段串联、子 shell 或 `$` 展开一律返回 `false`（fail-closed），
 * 确保 `allow` 规则与建议规则推导不会静默放行复合命令。
 */
export function isSinglePlainShellCommand(trimmedCmd: string): boolean {
  if (SHELL_COMPOUND_METACHAR_RE.test(trimmedCmd)) {
    return false;
  }
  const segments = splitSegments(trimmedCmd);
  return (
    segments !== undefined &&
    segments.length === 1 &&
    !segments[0]!.hadSubshell &&
    !segments[0]!.hadDollar
  );
}

function isPowerShellInterpreter(interpreter?: string): boolean {
  if (!interpreter) return false;
  const lower = interpreter.toLowerCase();
  return lower === 'pwsh' || lower.includes('powershell');
}

/** 剥离段首尾可能包裹命令的子 shell `(...)` 或花括号 `{ ... }` 分组定界符。 */
function stripGroupingDelimiters(rawSegment: string): string {
  let current = rawSegment.trim();
  while (current.length > 0) {
    const prev = current;
    if (current.startsWith('(') || current.startsWith('{')) {
      current = current.slice(1).trim();
    }
    if (current.endsWith(')') || current.endsWith('}') || current.endsWith(';')) {
      current = current.slice(0, -1).trim();
    }
    if (current === prev) break;
  }
  return current;
}

/**
 * 为 `deny` 规则防御性提取所有潜在命令段：
 * 当标准 `splitSegments` 因 `$()` / `` ` `` / `<(` / 未闭合引号返回 `undefined` 时，
 * 按复合分隔符与命令替换边界拆出全部候选片段，防止攻击者借前导命令替换遮蔽后段被拒命令。
 */
function extractDefensiveDenySegments(trimmedCmd: string, powershell: boolean): string[] {
  const parsed = splitSegments(trimmedCmd, powershell);
  if (parsed && parsed.length > 0) {
    return parsed.map((segment) => segment.text);
  }
  const candidates = new Set<string>([trimmedCmd]);
  const splitParts = trimmedCmd.split(/(?:\r?\n|&&|\|\||[;|&`]|<\(|>\(|\$\(|\$\{|[()])+/);
  for (const part of splitParts) {
    const trimmed = part.trim();
    if (trimmed) candidates.add(trimmed);
  }
  return [...candidates];
}

/** `deny` 规则剥离的常见命令包装器集合。 */
const DENY_SHELL_WRAPPERS = new Set([
  'command',
  'time',
  'env',
  'exec',
  'builtin',
  'nohup',
  'nice',
  'ionice',
  'timeout',
  'stdbuf',
  'sudo',
  'doas',
]);

/** 各命令包装器的取值型选项（独立空白分隔形态需连同下一词一并跳过）。 */
const DENY_WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string', '-P', '-a', '--argv0']),
  nice: new Set(['-n', '--adjustment']),
  timeout: new Set(['-k', '--kill-after', '-s', '--signal']),
  stdbuf: new Set(['-i', '--input', '-o', '--output', '-e', '--error']),
  ionice: new Set([
    '-c',
    '--class',
    '-n',
    '--classdata',
    '-p',
    '--pid',
    '-P',
    '--pgid',
    '-u',
    '--uid',
  ]),
  sudo: new Set([
    '-u',
    '--user',
    '-g',
    '--group',
    '-h',
    '--host',
    '-p',
    '--prompt',
    '-r',
    '--role',
    '-t',
    '--type',
    '-C',
    '--close-from',
    '-D',
    '--chdir',
    '-R',
    '--chroot',
    '-T',
    '--command-timeout',
    '-U',
    '--other-user',
  ]),
  doas: new Set(['-u', '-C']),
  exec: new Set(['-a']),
};

/** 归一化 tokens[startIdx..] 为 `deny` 匹配用的「基名 + 参数」串。 */
function formatNormalizedDenyTokens(
  tokens: readonly string[],
  startIdx: number,
  powershell: boolean,
): string {
  if (startIdx >= tokens.length) return '';
  const rawExec = tokens[startIdx]!;
  const baseExec = path.posix.basename(rawExec.replace(/\\/g, '/'));
  const normalizedExec =
    powershell || process.platform === 'win32' ? baseExec.toLowerCase() : baseExec;
  const normalizedArgs = tokens
    .slice(startIdx + 1)
    .map((arg) => (powershell ? arg.toLowerCase() : arg));
  return [normalizedExec, ...normalizedArgs].join(' ');
}

/**
 * 归一化单段 shell 命令用于 `deny` 规则防御性匹配：
 * 剥离分组定界符、前导 `KEY=VAL` 环境变量赋值与常见包装器（含其取值型选项及 `timeout` 时长参数），
 * 复用引号与转义感知分词器 `splitWords` 还原词内引号与转义，去除可执行文件路径前缀并折叠空白，
 * 防止复合命令、包装器选项、词内引号/转义、大小写变体、绝对路径或子 shell 分组绕过拒绝规则。
 *
 * 返回所有层级的候选命令串（既包含最外层包装器本身，也包含彻底剥离后的内层真实命令），
 * 保证 `deny: "sudo *"` 与 `deny: "rm -rf *"` 均可命中 `sudo rm -rf /`。
 */
function normalizeDenyShellSegmentCandidates(rawSegment: string, powershell: boolean): string[] {
  const stripped = stripGroupingDelimiters(rawSegment);
  if (!stripped) return [];
  const parsedWords = splitWords(stripped, powershell);
  const tokens =
    parsedWords && parsedWords.length > 0
      ? parsedWords
      : stripped
          .split(/\s+/)
          .map((tok) => tok.replace(/['"]/g, ''))
          .filter(Boolean);
  const candidates = new Set<string>();
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    const baseTok = path.posix.basename(tok.replace(/\\/g, '/')).toLowerCase();
    if (DENY_SHELL_WRAPPERS.has(baseTok)) {
      const outer = formatNormalizedDenyTokens(tokens, idx, powershell);
      if (outer) candidates.add(outer);
      const valueFlags = DENY_WRAPPER_VALUE_FLAGS[baseTok];
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
        const flagTok = tokens[idx]!;
        idx += 1;
        if (flagTok === '--') break;
        if (!flagTok.includes('=') && valueFlags?.has(flagTok) && idx < tokens.length) {
          idx += 1;
        }
      }
      // `timeout [FLAGS] DURATION COMMAND ...`：跳过必需的位置时长参数
      if (baseTok === 'timeout' && idx < tokens.length && !tokens[idx]!.startsWith('-')) {
        idx += 1;
      }
      continue;
    }
    break;
  }
  const inner = formatNormalizedDenyTokens(tokens, idx, powershell);
  if (inner) candidates.add(inner);
  return [...candidates];
}

function matchSingleNormalizedShellPattern(
  normalizedPat: string,
  normalizedCmd: string,
  caseInsensitive: boolean,
): boolean {
  if (!normalizedCmd || !normalizedPat) return false;
  const pat = caseInsensitive ? normalizedPat.toLowerCase() : normalizedPat;
  const cmd = caseInsensitive ? normalizedCmd.toLowerCase() : normalizedCmd;
  const cmdFirst = cmd.split(' ', 1)[0] ?? '';
  const patFirst = pat.split(' ', 1)[0] ?? '';
  if (!cmdFirst || cmdFirst !== patFirst) return false;

  if (pat.endsWith(' *')) {
    const prefix = pat.slice(0, -2).trim();
    return cmd === prefix || cmd.startsWith(`${prefix} `);
  }
  if (pat.endsWith('*')) {
    const prefix = pat.slice(0, -1);
    return cmd.startsWith(prefix);
  }
  return cmd === pat;
}

/**
 * 匹配单条 `run_command` 规则模式与实际命令行。
 *
 * 设计取舍与安全边界：
 * - `forAllow === true`：严格拒绝复合命令、未闭合引号与子 shell，且要求字面单命令精准匹配（fail-closed）；
 * - `forAllow === false`（`deny`）：拆解复合命令及子 shell / 替换段并对每段做引号/转义/包装词/路径/空白归一，任一段命中即拒绝。
 */
export function matchShellCommandPattern(
  pattern: string,
  command: string,
  forAllow: boolean,
  interpreter?: string,
): boolean {
  const trimmedCmd = command.trim();
  const trimmedPat = pattern.trim();
  if (!trimmedCmd || !trimmedPat) return false;
  if (forAllow) {
    if (!isSinglePlainShellCommand(trimmedCmd)) return false;
    const cmdFirst = trimmedCmd.split(/\s+/, 1)[0] ?? '';
    const patFirst = trimmedPat.split(/\s+/, 1)[0] ?? '';
    if (!cmdFirst || cmdFirst !== patFirst) return false;

    if (trimmedPat.endsWith(' *')) {
      const prefix = trimmedPat.slice(0, -2).trim();
      return trimmedCmd === prefix || trimmedCmd.startsWith(`${prefix} `);
    }
    if (trimmedPat.endsWith('*')) {
      const prefix = trimmedPat.slice(0, -1);
      return trimmedCmd.startsWith(prefix);
    }
    return trimmedCmd === trimmedPat;
  }

  const powershell = isPowerShellInterpreter(interpreter);
  const caseInsensitive = powershell || process.platform === 'win32';
  const normalizedPat = trimmedPat.replace(/\s+/g, ' ');
  const rawSegments = extractDefensiveDenySegments(trimmedCmd, powershell);
  for (const rawSeg of rawSegments) {
    for (const normalizedSeg of normalizeDenyShellSegmentCandidates(rawSeg, powershell)) {
      if (matchSingleNormalizedShellPattern(normalizedPat, normalizedSeg, caseInsensitive)) {
        return true;
      }
    }
  }
  return false;
}
