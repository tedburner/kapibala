import path from 'node:path';
import { type ShellCommandClass, splitSegments, splitWords } from '../shell/command-class.js';
import type { Capability } from '../tools/index.js';
import type { ApprovalRequest } from './approval.js';
import { normalizePathSegments, normalizeWorkspacePathIdentity } from './escape-paths.js';
import type { ShellScope } from './permissions.js';
import { isProtectedWorkspacePath } from './sandbox.js';

export type { ShellCommandClass };

/** 权限规则生效作用域：会话内存、项目配置（需信任+摘要确认）或用户全局配置。 */
export type PermissionRuleScope = 'session' | 'project' | 'global';

/** 持久化权限规则动作；冲突求值一律遵循最严优先（`deny > ask > allow`）。 */
export type PermissionRuleEffect = 'allow' | 'deny';

/**
 * 面向三级持久化与审批记忆的结构化权限规则条目（016 §6 / 019 §6）。
 *
 * 约束与安全边界：
 * - `resource` 必须在写入与加载双侧通过 `validatePermissionRule` 校验，拒绝裸通配符、命令串联、路径穿越与硬禁区；
 * - `allow` 规则受 `maxClass` 风险上限封顶：即使 `resource` 命中，若实际调用风险高于 `maxClass`，规则自动失效并回落询问；
 * - 项目级 `allow` 规则的 `maxClass` 硬封顶为 `'workspace-write'`，高于该级别的网络/破坏性规则仅允许存于全局或会话内。
 */
export interface PermissionRuleEntry {
  readonly id: string;
  readonly action: string;
  readonly resource: string;
  readonly effect: PermissionRuleEffect;
  readonly maxClass: ShellCommandClass;
  readonly createdAt?: number;
  readonly note?: string;
}

/** 带作用域来源归因的规则条目，供策略层在审计中精确记录 `rule_project` / `rule_global` / `session_cache`。 */
export interface ScopedPermissionRuleEntry {
  readonly scope: PermissionRuleScope;
  readonly rule: PermissionRuleEntry;
}

/** 审批卡自动推导出的建议记忆规则预览，不含 `id` 与 `effect`（由用户点击决定作用域与允许/拒绝）。 */
export interface SuggestedPermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly maxClass: ShellCommandClass;
}

/** 单次审批或批次项的影响面摘要：写入路径列表与是否涉及外部网络。 */
export interface ApprovalImpact {
  readonly writes: readonly string[];
  readonly network: boolean;
}

/** 同批同类合并审批卡中的单条子调用摘要（`P2.1`）。 */
export interface ApprovalBatchItem {
  readonly id: string;
  readonly toolName: string;
  readonly summary: string;
  readonly impact: ApprovalImpact;
}

/** 规则静态合法性校验结果。 */
export type PermissionRuleValidationResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: string };

/** 结构化规则求值命中结果；未命中时返回 `undefined` 交回模式默认裁决。 */
export interface PermissionRuleEvaluationHit {
  readonly decision: PermissionRuleEffect;
  readonly source: 'session_cache' | 'rule_project' | 'rule_global';
  readonly ruleId: string;
  readonly ruleScope: PermissionRuleScope;
}

/** 文件写入类内置工具集合；其 `resource` 必须为工作区相对路径或受控目录 glob。 */
export const FILE_WRITE_RULE_ACTIONS = new Set<string>([
  'write_file',
  'edit_file',
  'multi_edit',
  'apply_patch',
]);

/**
 * 七值 `ShellCommandClass` 的单调风险序；用于 `maxClass` 上限封顶判定。
 *
 * 设计取舍：`unknown` 排在最高位，确保无法静态判读的命令或高危未知工具永不会被低风险 `allow` 规则静默放行（fail-closed）。
 */
export const SHELL_COMMAND_CLASS_RANK: Readonly<Record<ShellCommandClass, number>> = Object.freeze({
  read: 0,
  'workspace-write': 1,
  'vcs-write': 2,
  network: 3,
  destructive: 4,
  escape: 5,
  unknown: 6,
});

const VALID_SHELL_CLASSES = new Set<string>(Object.keys(SHELL_COMMAND_CLASS_RANK));

/** 校验给定值是否为合法的七值 `ShellCommandClass`。 */
export function isValidShellCommandClass(value: unknown): value is ShellCommandClass {
  return typeof value === 'string' && VALID_SHELL_CLASSES.has(value);
}

/** 比较两个风险类别的危险程度；返回负值表示 `a` 低于 `b`，0 表示同级，正值表示更高。 */
export function compareShellCommandClass(a: ShellCommandClass, b: ShellCommandClass): number {
  return SHELL_COMMAND_CLASS_RANK[a] - SHELL_COMMAND_CLASS_RANK[b];
}

/**
 * 判断实际调用风险等级是否处于规则允许的 `maxClass` 上限以内。
 * 只有 `actual <= maxClass` 时 `allow` 规则才可生效；`deny` 规则不受此限制（始终收紧）。
 *
 * 安全边界：`maxClass === 'unknown'` 不视作「放行全部风险等级」的通配上限，仅允许精确匹配 `actual === 'unknown'`，
 * 杜绝借助 `unknown` 最高秩顺带放行 `network` / `destructive` / `escape` 操作。
 */
export function isRiskClassWithinCeiling(
  actual: ShellCommandClass,
  maxClass: ShellCommandClass,
): boolean {
  if (maxClass === 'unknown') {
    return actual === 'unknown';
  }
  return SHELL_COMMAND_CLASS_RANK[actual] <= SHELL_COMMAND_CLASS_RANK[maxClass];
}

/**
 * 判断给定的 `maxClass` 是否满足项目级 `allow` 规则硬上限（最高仅允许 `'workspace-write'`）。
 * 防止恶意或未充分审阅的仓库 `.kapibala/permissions.json` 通过项目规则自动放行 `network` / `destructive` / `escape` 操作。
 */
export function isProjectAllowMaxClassAllowed(maxClass: ShellCommandClass): boolean {
  return SHELL_COMMAND_CLASS_RANK[maxClass] <= SHELL_COMMAND_CLASS_RANK['workspace-write'];
}

/** Shell 规则禁止出现的组合、后台并发、子 shell 分组、重定向或命令/变量替换元字符。 */
const SHELL_COMPOUND_METACHAR_RE = /[&;|`<>\r\n$(){}]/;
/** 批次审批合并允许的最大 shell 命令原文长度（与宿主审批展示 800 字符及 Wire 1024 上限对齐）。 */
const MAX_APPROVAL_COMMAND_SUMMARY_CHARS = 800;
const MAX_APPROVAL_BATCH_ITEMS = 32;
const EXECUTABLE_TOKEN_RE = /^[A-Za-z0-9._-]+$/;
const SUBCOMMAND_TOKEN_RE = /^[A-Za-z0-9._:-]+$/;

/** 检查字符串是否包含 ASCII 控制符、C1 控制符（0x80–0x9F）或 Unicode BiDi 方向覆盖符，防止终端审批预览视觉欺骗。 */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 检查工作区路径模式是否可能命中内置硬禁区（`.git`、`.kapibala`、`.env*`、`.envrc`）。
 * 任何显式或通配覆盖上述硬禁区的模式均禁止写入文件写规则，避免给用户制造「已放行但永远被硬拒」的错觉或误导。
 */
function patternTargetsProtectedZone(rawPattern: string): boolean {
  const normalized = normalizePathSegments(rawPattern).toLowerCase();
  if (!normalized) return true;
  if (isProtectedWorkspacePath(normalized)) return true;

  const segments = normalized.split('/');
  for (const segment of segments) {
    if (!segment) continue;
    if (
      segment === '.git' ||
      segment === '.kapibala' ||
      segment === '.agents' ||
      segment === '.envrc'
    ) {
      return true;
    }
    if (
      segment === '.env' ||
      segment === '.env*' ||
      (segment.startsWith('.env.') && !/^\.env\.(example|sample|template)$/.test(segment))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 校验单条权限规则的结构、动作名、风险上限与资源模式合法性。
 *
 * 校验矩阵：
 * - `run_command`：首词必须为无通配可执行名，拒绝裸 `*`、首词通配与任何管道/串联/替换/重定向元字符；
 * - 文件写工具（`write_file` / `edit_file` / `multi_edit` / `apply_patch`）：仅允许工作区相对路径或受控子目录 glob，
 *   拒绝绝对路径、`..` 穿越、裸 `*`/`**` 与硬禁区路径；
 * - `web_fetch`：仅允许 `http://` 或 `https://` 且无凭据、无通配主机的确定站点前缀；
 * - 其它工具：拒绝空串、裸 `*`/`**` 与控制字符。
 */
export function validatePermissionRule(entry: PermissionRuleEntry): PermissionRuleValidationResult {
  if (!entry || typeof entry !== 'object') {
    return { valid: false, reason: '规则条目必须是有效对象' };
  }
  if (
    typeof entry.id !== 'string' ||
    !entry.id.trim() ||
    entry.id.length > 128 ||
    hasControlChar(entry.id)
  ) {
    return { valid: false, reason: '规则 ID 必须为非空且不含控制字符的短字符串' };
  }
  if (
    typeof entry.action !== 'string' ||
    !entry.action.trim() ||
    /\s|[*?]/.test(entry.action) ||
    hasControlChar(entry.action)
  ) {
    return { valid: false, reason: '规则 action 必须为精确工具名（禁止空白与通配符）' };
  }
  if (entry.effect !== 'allow' && entry.effect !== 'deny') {
    return { valid: false, reason: '规则 effect 只能为 allow 或 deny' };
  }
  if (!isValidShellCommandClass(entry.maxClass)) {
    return { valid: false, reason: `未知的 maxClass 风险等级: ${String(entry.maxClass)}` };
  }
  if (typeof entry.resource !== 'string') {
    return { valid: false, reason: '规则 resource 必须为字符串' };
  }
  const resource = entry.resource.trim();
  if (!resource || resource.length > 512 || hasControlChar(resource)) {
    return { valid: false, reason: '规则 resource 不能为空、超长或包含控制字符' };
  }

  if (entry.action === 'run_command') {
    if (SHELL_COMPOUND_METACHAR_RE.test(resource)) {
      return {
        valid: false,
        reason: 'run_command 规则禁止包含串联、管道、重定向或变量替换元字符',
      };
    }
    const tokens = resource.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
      return { valid: false, reason: 'run_command 规则缺少可执行程序名' };
    }
    const executable = tokens[0]!;
    if (!EXECUTABLE_TOKEN_RE.test(executable)) {
      return {
        valid: false,
        reason: 'run_command 规则首词必须为精确程序名（禁止裸 * 或前缀通配）',
      };
    }
    for (let index = 1; index < tokens.length; index++) {
      const token = tokens[index]!;
      const isLast = index === tokens.length - 1;
      if (token.includes('?')) {
        return { valid: false, reason: 'run_command 规则不支持 ? 通配符' };
      }
      if (token.includes('*')) {
        if (!isLast || token.indexOf('*') !== token.length - 1) {
          return { valid: false, reason: 'run_command 规则仅允许末尾单个 * 前缀匹配' };
        }
      }
    }
    return { valid: true };
  }

  if (FILE_WRITE_RULE_ACTIONS.has(entry.action)) {
    const slashNormalized = resource.replace(/\\/g, '/');
    if (
      slashNormalized.startsWith('/') ||
      slashNormalized.startsWith('~/') ||
      slashNormalized === '~' ||
      /^[A-Za-z]:/.test(slashNormalized) ||
      slashNormalized.includes(':')
    ) {
      return { valid: false, reason: '文件写规则仅允许工作区相对路径（禁止绝对路径与盘符）' };
    }
    const cleaned = slashNormalized.replace(/^\.\//, '').replace(/\/+$/, '');
    if (
      !cleaned ||
      cleaned === '*' ||
      cleaned === '**' ||
      cleaned === '**/*' ||
      cleaned === '*.*'
    ) {
      return { valid: false, reason: '文件写规则禁止使用覆盖全工作区的裸通配符' };
    }
    const segments = cleaned.split('/');
    if (segments.some((seg) => seg === '..' || seg === '')) {
      return { valid: false, reason: '文件写规则禁止包含 .. 路径穿越或空路径段' };
    }
    if (segments.every((seg) => seg === '*' || seg === '**' || seg === '*.*')) {
      return { valid: false, reason: '文件写规则禁止使用覆盖全工作区的裸通配符' };
    }
    if (patternTargetsProtectedZone(cleaned)) {
      return {
        valid: false,
        reason: '文件写规则禁止指向硬禁区（.git / .kapibala / .agents / .env* / .envrc）',
      };
    }
    return { valid: true };
  }

  if (entry.action === 'web_fetch') {
    if (resource === '*' || resource === '**') {
      return { valid: false, reason: 'web_fetch 规则禁止裸通配符' };
    }
    const hasTrailingWildcard = resource.endsWith('*');
    const withoutStar = hasTrailingWildcard ? resource.slice(0, -1) : resource;
    if (withoutStar.includes('*') || withoutStar.includes('?')) {
      return {
        valid: false,
        reason: 'web_fetch 规则仅支持末尾单个 * 路径前缀匹配，禁止通配主机名',
      };
    }
    let parsed: URL;
    try {
      parsed = new URL(withoutStar);
    } catch {
      return { valid: false, reason: 'web_fetch 规则必须为合法的 http:// 或 https:// 站点前缀' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { valid: false, reason: 'web_fetch 规则仅允许 http:// 或 https:// 协议' };
    }
    if (parsed.username || parsed.password) {
      return { valid: false, reason: 'web_fetch 规则禁止携带 URL 内嵌凭据' };
    }
    if (!parsed.hostname || parsed.hostname.includes('*')) {
      return { valid: false, reason: 'web_fetch 规则必须包含确定的主机名' };
    }
    // 要求带有明确路径前缀（至少为 `/`），杜绝 `https://example.com*` 误匹配 `https://example.com.evil.com`
    const afterScheme = withoutStar.slice(parsed.protocol.length + 2);
    if (!afterScheme.includes('/')) {
      return {
        valid: false,
        reason: 'web_fetch 规则必须在主机名后包含路径斜杠（例如 https://example.com/*）',
      };
    }
    return { valid: true };
  }

  if (resource === '*' || resource === '**') {
    return { valid: false, reason: '权限规则禁止裸通配符' };
  }
  return { valid: true };
}

/** 校验单条规则，不合法时直接抛出包含可读原因的错误（写入侧强约束）。 */
export function assertValidPermissionRule(entry: PermissionRuleEntry): void {
  const result = validatePermissionRule(entry);
  if (!result.valid) {
    throw new Error(`Invalid permission rule (${entry.id || entry.action}): ${result.reason}`);
  }
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 将受控工作区路径 glob（支持 `**` 与单段 `*`/`?`）编译为完整锚定正则；规则统一按 `/` 分隔以兼容跨平台仓库规则。 */
function compileWorkspaceGlob(pattern: string): RegExp {
  const cleaned = normalizeWorkspacePathIdentity(pattern.replace(/\\/g, '/'));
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
  return new RegExp(regexSource, process.platform === 'win32' ? 'i' : '');
}

/** 校验命令是否为不含复合元字符、子 shell 或变量展开的单一干净命令片段。 */
function isSinglePlainShellCommand(trimmedCmd: string): boolean {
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

/**
 * 归一化单段 shell 命令用于 `deny` 规则防御性匹配：
 * 剥离分组定界符、前导 `KEY=VAL` 环境变量赋值与 `command`/`time`/`env` 包装词，
 * 复用引号与转义感知分词器 `splitWords` 还原词内引号与转义，去除可执行文件路径前缀并折叠空白，
 * 防止复合命令、词内引号/转义、大小写变体、绝对路径或子 shell 分组绕过拒绝规则。
 */
function normalizeDenyShellSegment(rawSegment: string, powershell: boolean): string {
  const stripped = stripGroupingDelimiters(rawSegment);
  if (!stripped) return '';
  const parsedWords = splitWords(stripped, powershell);
  const tokens =
    parsedWords && parsedWords.length > 0
      ? parsedWords
      : stripped
          .split(/\s+/)
          .map((tok) => tok.replace(/['"]/g, ''))
          .filter(Boolean);
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    const lowerTok = tok.toLowerCase();
    if (lowerTok === 'command' || lowerTok === 'time' || lowerTok === 'env') {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
        idx += 1;
      }
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return '';
  const rawExec = tokens[idx]!;
  const baseExec = path.posix.basename(rawExec.replace(/\\/g, '/'));
  const normalizedExec =
    powershell || process.platform === 'win32' ? baseExec.toLowerCase() : baseExec;
  const normalizedArgs = tokens.slice(idx + 1).map((arg) => (powershell ? arg.toLowerCase() : arg));
  return [normalizedExec, ...normalizedArgs].join(' ');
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
 * 匹配单条 `run_command` 规则模式与实际命令行：
 * - `forAllow === true`：严格拒绝复合命令、未闭合引号与子 shell，且要求字面单命令精准匹配；
 * - `forAllow === false`（`deny`）：拆解复合命令及子 shell / 替换段并对每段做引号/转义/包装词/路径/空白归一，任一段命中即拒绝。
 */
function matchShellCommandPattern(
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
    const normalizedSeg = normalizeDenyShellSegment(rawSeg, powershell);
    if (matchSingleNormalizedShellPattern(normalizedPat, normalizedSeg, caseInsensitive)) {
      return true;
    }
  }
  return false;
}

/** 匹配单条 `web_fetch` 站点前缀规则与规范化目标 URL（强制同源校验防前缀域名劫持）。 */
function matchWebFetchPattern(pattern: string, rawUrl: string): boolean {
  let targetUrl: URL;
  try {
    targetUrl = new URL(rawUrl);
  } catch {
    return false;
  }
  const trimmedPat = pattern.trim();
  const isPrefix = trimmedPat.endsWith('*');
  const basePattern = isPrefix ? trimmedPat.slice(0, -1) : trimmedPat;
  let patternUrl: URL;
  try {
    patternUrl = new URL(basePattern);
  } catch {
    return false;
  }
  if (targetUrl.origin.toLowerCase() !== patternUrl.origin.toLowerCase()) {
    return false;
  }
  const normalizedTarget = targetUrl.toString();
  const normalizedPattern = patternUrl.toString();
  return isPrefix
    ? normalizedTarget.startsWith(normalizedPattern)
    : normalizedTarget === normalizedPattern;
}

/**
 * 校验单个具体调用目标是否命中给定规则的资源模式。
 * `forAllow` 控制 `run_command` 在匹配 `allow` 规则时拒绝携带复合元字符的命令，
 * 并在文件写工具匹配 `allow` 规则时对包含 `..` 穿越段或绝对路径（POSIX `/`、Windows 盘符、UNC `//`、`~/`）的目标一律 fail-closed 拒绝，
 * 而 `deny` 规则保持词法折叠后的严格拦截。
 */
export function matchPermissionRuleResource(
  action: string,
  pattern: string,
  target: {
    readonly command?: string;
    readonly path?: string;
    readonly url?: string;
    readonly resourceKey?: string;
  },
  forAllow = true,
): boolean {
  return matchPermissionRuleResourceWithInterpreter(action, pattern, target, forAllow);
}

function matchPermissionRuleResourceWithInterpreter(
  action: string,
  pattern: string,
  target: {
    readonly command?: string;
    readonly interpreter?: string;
    readonly path?: string;
    readonly url?: string;
    readonly resourceKey?: string;
  },
  forAllow = true,
): boolean {
  if (action === 'run_command') {
    if (!target.command) return false;
    return matchShellCommandPattern(pattern, target.command, forAllow, target.interpreter);
  }
  if (FILE_WRITE_RULE_ACTIONS.has(action)) {
    if (!target.path) return false;
    const isWin = process.platform === 'win32';
    const rawSlash = isWin ? target.path.replace(/\\/g, '/') : target.path;
    const isAbsoluteLike =
      rawSlash.startsWith('/') ||
      rawSlash.startsWith('~/') ||
      rawSlash === '~' ||
      (isWin ? /^[A-Za-z]:/.test(rawSlash) : /^[A-Za-z]:[/\\]/.test(rawSlash));
    const hasTraversal = rawSlash.split('/').some((segment) => segment === '..');
    if (forAllow && (isAbsoluteLike || hasTraversal)) {
      return false;
    }
    const normalizedPath = normalizeWorkspacePathIdentity(path.posix.normalize(rawSlash)).replace(
      /^\/+/,
      '',
    );
    if (!normalizedPath) return false;
    if (forAllow && normalizedPath.split('/').some((segment) => segment === '..')) {
      return false;
    }
    const re = compileWorkspaceGlob(pattern);
    return re.test(normalizedPath);
  }
  if (action === 'web_fetch') {
    if (!target.url) return false;
    return matchWebFetchPattern(pattern, target.url);
  }
  const candidate = target.resourceKey ?? '';
  if (!candidate) return false;
  const trimmed = pattern.trim();
  if (trimmed.endsWith('*')) {
    return candidate.startsWith(trimmed.slice(0, -1));
  }
  return candidate === trimmed;
}

/** 将工具调用的静态能力、命令分类与写路径预检结果归一为统一的七值 `ShellCommandClass` 风险等级。 */
export function classifyToolCallRiskClass(input: {
  readonly toolName: string;
  readonly capabilities: readonly Capability[];
  readonly dangerous?: boolean;
  readonly commandClass?: ShellCommandClass;
  readonly fileWriteRequiresAsk?: boolean;
}): ShellCommandClass {
  if (input.commandClass !== undefined) {
    return input.commandClass;
  }
  if (input.toolName === 'web_fetch' || input.capabilities.includes('net:outbound')) {
    return 'network';
  }
  if (FILE_WRITE_RULE_ACTIONS.has(input.toolName) || input.capabilities.includes('fs:write')) {
    return input.fileWriteRequiresAsk ? 'escape' : 'workspace-write';
  }
  if (input.capabilities.length > 0 && input.capabilities.every((cap) => cap === 'fs:read')) {
    return 'read';
  }
  if (input.dangerous || input.capabilities.includes('exec')) {
    return 'unknown';
  }
  return 'unknown';
}

function scopeToDecisionSource(
  scope: PermissionRuleScope,
): 'session_cache' | 'rule_project' | 'rule_global' {
  if (scope === 'project') return 'rule_project';
  if (scope === 'global') return 'rule_global';
  return 'session_cache';
}

/**
 * 在合并后的三级规则表（`session` + `project` + `global`）上按「最严优先 + `maxClass` 封顶 + 多路径全覆盖」求值。
 *
 * 铁律：
 * 1. 所有 `deny` 规则先于任何 `allow` 规则求值，且 `deny` 不受 `maxClass` 封顶（多文件写操作中只要任一路径命中 `deny` 即整批拒绝）；
 * 2. `allow` 规则必须满足 `isRiskClassWithinCeiling(context.riskClass, rule.maxClass)`；若实际风险超限则规则静默跳过，回落询问；
 * 3. 多文件写工具（如 `apply_patch`）要求 `impactedPaths` 中**每一条**目标路径都被至少一条合规 `allow` 规则覆盖，缺一即不放行。
 */
export function evaluatePermissionRuleEntries(
  entries: readonly ScopedPermissionRuleEntry[],
  context: {
    readonly toolName: string;
    readonly riskClass: ShellCommandClass;
    readonly shell?: ShellScope;
    readonly impactedPaths?: readonly string[];
    readonly url?: string;
    readonly resourceKey?: string;
  },
): PermissionRuleEvaluationHit | undefined {
  if (entries.length === 0) return undefined;
  const relevant = entries.filter(
    (item) => item.rule.action === context.toolName && validatePermissionRule(item.rule).valid,
  );
  if (relevant.length === 0) return undefined;

  const isFileWrite = FILE_WRITE_RULE_ACTIONS.has(context.toolName);
  const paths = (context.impactedPaths ?? [])
    .map((p) => normalizeWorkspacePathIdentity(p))
    .filter(Boolean);

  // 1. 最严优先：先扫描全部作用域的 deny 规则（含多路径任一命中）
  for (const item of relevant) {
    if (item.rule.effect !== 'deny') continue;
    if (isFileWrite) {
      if (
        paths.some((targetPath) =>
          matchPermissionRuleResource(
            context.toolName,
            item.rule.resource,
            { path: targetPath },
            false,
          ),
        )
      ) {
        return {
          decision: 'deny',
          source: scopeToDecisionSource(item.scope),
          ruleId: item.rule.id,
          ruleScope: item.scope,
        };
      }
      continue;
    }
    if (
      matchPermissionRuleResourceWithInterpreter(
        context.toolName,
        item.rule.resource,
        {
          command: context.shell?.command,
          interpreter: context.shell?.interpreter,
          url: context.url,
          resourceKey: context.resourceKey,
        },
        false,
      )
    ) {
      return {
        decision: 'deny',
        source: scopeToDecisionSource(item.scope),
        ruleId: item.rule.id,
        ruleScope: item.scope,
      };
    }
  }

  // 2. 再扫描受 maxClass 封顶约束的 allow 规则（项目级 allow 在 Core 层同样强制 <= workspace-write）
  const eligibleAllows = relevant.filter(
    (item) =>
      item.rule.effect === 'allow' &&
      (item.scope !== 'project' || isProjectAllowMaxClassAllowed(item.rule.maxClass)) &&
      isRiskClassWithinCeiling(context.riskClass, item.rule.maxClass),
  );
  if (eligibleAllows.length === 0) return undefined;

  if (isFileWrite) {
    if (paths.length === 0) return undefined;
    let firstMatched: ScopedPermissionRuleEntry | undefined;
    for (const targetPath of paths) {
      const matched = eligibleAllows.find((item) =>
        matchPermissionRuleResource(
          context.toolName,
          item.rule.resource,
          { path: targetPath },
          true,
        ),
      );
      if (!matched) return undefined;
      if (!firstMatched) firstMatched = matched;
    }
    if (!firstMatched) return undefined;
    return {
      decision: 'allow',
      source: scopeToDecisionSource(firstMatched.scope),
      ruleId: firstMatched.rule.id,
      ruleScope: firstMatched.scope,
    };
  }

  const matchedAllow = eligibleAllows.find((item) =>
    matchPermissionRuleResource(
      context.toolName,
      item.rule.resource,
      {
        command: context.shell?.command,
        url: context.url,
        resourceKey: context.resourceKey,
      },
      true,
    ),
  );
  if (!matchedAllow) return undefined;
  return {
    decision: 'allow',
    source: scopeToDecisionSource(matchedAllow.scope),
    ruleId: matchedAllow.rule.id,
    ruleScope: matchedAllow.scope,
  };
}

/** 计算多条工作区相对路径的最长公共目录前缀（不含文件名本身）；无公共子目录返回空串。 */
function commonRelativeDirectory(relativePaths: readonly string[]): string {
  const dirs = relativePaths.map((p) => {
    const norm = normalizeWorkspacePathIdentity(p);
    const idx = norm.lastIndexOf('/');
    return idx > 0 ? norm.slice(0, idx).split('/') : [];
  });
  if (dirs.length === 0 || dirs.some((d) => d.length === 0)) return '';
  let common = dirs[0]!;
  for (let i = 1; i < dirs.length; i++) {
    const current = dirs[i]!;
    let k = 0;
    while (k < common.length && k < current.length && common[k] === current[k]) k++;
    common = common.slice(0, k);
    if (common.length === 0) return '';
  }
  return common.join('/');
}

/**
 * 为人工审批请求推导安全、可读的建议持久化规则（供审批卡展示「记住规则」及 `allow_session/project/global` 落盘）。
 *
 * 边界：
 * - 复合 shell 命令、触碰硬禁区或工作区根裸通配等无法构造安全窄规则的调用一律返回 `undefined`；
 * - 生成结果必须先通过 `validatePermissionRule` 复验，保证不会给出非法或自相矛盾的建议。
 */
export function deriveSuggestedRule(input: {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly rootDir: string;
  readonly shell?: ShellScope;
  readonly riskClass: ShellCommandClass;
  readonly impactedPaths?: readonly string[];
}): SuggestedPermissionRule | undefined {
  let resource: string | undefined;

  if (input.toolName === 'run_command') {
    // 未知/破坏性/越界命令绝不自动推导通配 `run_command` 放行规则，避免生成过宽持久化授权。
    if (
      input.riskClass === 'unknown' ||
      input.riskClass === 'destructive' ||
      input.riskClass === 'escape'
    ) {
      return undefined;
    }
    const cmd = input.shell?.command?.trim() ?? '';
    if (!cmd || !isSinglePlainShellCommand(cmd)) return undefined;
    const tokens = cmd.split(/\s+/).filter(Boolean);
    const executable = tokens[0];
    if (!executable || !EXECUTABLE_TOKEN_RE.test(executable)) return undefined;
    if (tokens.length === 1) {
      resource = executable;
    } else if (
      tokens[1] &&
      SUBCOMMAND_TOKEN_RE.test(tokens[1]) &&
      !tokens[1].startsWith('-') &&
      !tokens[1].includes('/') &&
      !tokens[1].includes('\\')
    ) {
      resource = `${executable} ${tokens[1]}*`;
    } else {
      resource = `${executable} *`;
    }
  } else if (FILE_WRITE_RULE_ACTIONS.has(input.toolName)) {
    const rawPaths =
      input.impactedPaths && input.impactedPaths.length > 0
        ? input.impactedPaths
        : typeof input.input.path === 'string' && input.input.path.trim()
          ? [input.input.path.trim()]
          : [];
    if (rawPaths.length === 0) return undefined;
    const relPaths = rawPaths.map((p) => {
      const candidate = path.isAbsolute(p) ? path.relative(input.rootDir, p) : p;
      return normalizeWorkspacePathIdentity(candidate);
    });
    if (
      relPaths.some(
        (p) => !p || p.startsWith('..') || path.isAbsolute(p) || patternTargetsProtectedZone(p),
      )
    ) {
      return undefined;
    }
    if (relPaths.length === 1) {
      const only = relPaths[0]!;
      const slash = only.lastIndexOf('/');
      resource = slash > 0 ? `${only.slice(0, slash)}/**` : only;
    } else {
      const commonDir = commonRelativeDirectory(relPaths);
      if (!commonDir) return undefined;
      resource = `${commonDir}/**`;
    }
  } else if (input.toolName === 'web_fetch') {
    const rawUrl = typeof input.input.url === 'string' ? input.input.url.trim() : '';
    if (!rawUrl) return undefined;
    try {
      const parsed = new URL(rawUrl);
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        parsed.username ||
        parsed.password ||
        !parsed.hostname
      ) {
        return undefined;
      }
      resource = `${parsed.origin}/*`;
    } catch {
      return undefined;
    }
  } else {
    resource = input.toolName;
  }

  if (!resource) return undefined;
  const candidate: PermissionRuleEntry = {
    id: 'suggested',
    action: input.toolName,
    resource,
    effect: 'allow',
    maxClass: input.riskClass,
  };
  if (!validatePermissionRule(candidate).valid) return undefined;
  return {
    action: input.toolName,
    resource,
    maxClass: input.riskClass,
  };
}

/**
 * 为待人工审批请求生成单行可读目标摘要，供 `P2.1` 批次展开列表展示（不含未脱敏多行原文）。
 * Shell 命令截断上限与宿主 `describeApproval` 对齐（800 字符），避免审批卡在 240 字符处静默藏匿尾段参数。
 */
export function summarizeApprovalRequest(request: ApprovalRequest): string {
  if (request.shell?.command) {
    return request.shell.command.trim().slice(0, MAX_APPROVAL_COMMAND_SUMMARY_CHARS);
  }
  if (request.toolName === 'web_fetch' && typeof request.input.url === 'string') {
    return request.input.url.trim().slice(0, 240);
  }
  if (request.impactedPaths && request.impactedPaths.length > 0) {
    return request.impactedPaths.join(', ').slice(0, 240);
  }
  if (typeof request.input.path === 'string' && request.input.path.trim()) {
    return request.input.path.trim().slice(0, 240);
  }
  return request.toolName;
}

/**
 * 计算 `P2.1` 同类并发审批合并键：仅允许低风险类别（`read` / `workspace-write`）且具备确定
 * `(toolName, riskClass, suggestedRule.resource, shell.cwd, subagentOrigin)` 的请求合并；
 * 拒绝 `vcs-write` / `network` / `destructive` / `escape` / `unknown`、外部 MCP 身份、脚本摘要绑定
 * 以及超过 800 字符的长命令，确保高风险动作、不同工作目录或会被截断展示的命令永不混入批次审批。
 */
export function computeApprovalBatchKey(request: ApprovalRequest): string | undefined {
  if (!request.suggestedRule || !request.riskClass) return undefined;
  if (request.riskClass !== 'read' && request.riskClass !== 'workspace-write') return undefined;
  if (request.executionIdentity || request.shell?.scriptDigest) return undefined;
  if (
    request.shell?.command &&
    request.shell.command.trim().length > MAX_APPROVAL_COMMAND_SUMMARY_CHARS
  ) {
    return undefined;
  }
  const cwdKey = request.shell?.cwd ?? '';
  const originKey = request.subagentOrigin?.agentId ?? '';
  return `${request.toolName}\0${request.riskClass}\0${request.suggestedRule.resource}\0${cwdKey}\0${originKey}`;
}

/**
 * 将多条同键并发审批请求折叠为单张批次审批请求（`P2.1`）。
 *
 * 约束：调用方须先确认所有元素具有相同的 `computeApprovalBatchKey` 且数组长度介于 `1..32`；
 * 超出 32 条时直接抛错拦截，单条输入原样返回以避免为常规单次审批引入多余 `batchItems` 噪声。
 */
export function mergeApprovalBatchRequests(requests: readonly ApprovalRequest[]): ApprovalRequest {
  if (requests.length === 0) {
    throw new Error('mergeApprovalBatchRequests requires at least one request');
  }
  if (requests.length > MAX_APPROVAL_BATCH_ITEMS) {
    throw new Error(
      `mergeApprovalBatchRequests supports at most ${MAX_APPROVAL_BATCH_ITEMS} items per batch`,
    );
  }
  if (requests.length === 1) {
    return requests[0]!;
  }
  const lead = requests[0]!;
  const allWrites = new Set<string>();
  let anyNetwork = false;
  const batchItems: ApprovalBatchItem[] = requests.map((req, index) => {
    const writes = req.impact?.writes ?? req.impactedPaths ?? [];
    const network =
      req.impact?.network ??
      (req.toolName === 'web_fetch' || req.capabilities.includes('net:outbound'));
    for (const w of writes) allWrites.add(w);
    if (network) anyNetwork = true;
    return {
      id: `item-${index + 1}`,
      toolName: req.toolName,
      summary: summarizeApprovalRequest(req),
      impact: {
        writes: [...writes],
        network,
      },
    };
  });

  return {
    ...lead,
    sessionAllowed: requests.every((req) => req.sessionAllowed),
    projectRuleAllowed: requests.every((req) => Boolean(req.projectRuleAllowed)),
    impactedPaths: allWrites.size > 0 ? [...allWrites] : lead.impactedPaths,
    impact: {
      writes: [...allWrites],
      network: anyNetwork,
    },
    batchItems,
  };
}
