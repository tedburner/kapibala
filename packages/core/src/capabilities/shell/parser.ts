import path from 'node:path';
import {
  DANGEROUS_ENV_KEYS,
  PACKAGE_DIR_FLAGS,
  PACKAGE_MULTI_MANIFEST_FLAGS,
  PACKAGE_VALUE_FLAGS,
} from './tables.js';

/** 引号与转义感知分段后的单个命令片段元数据。 */
export type ShellCommandSegment = {
  text: string;
  hadSubstitution: boolean;
  hadDollar: boolean;
  hadSubshell: boolean;
};

/** 引号外重定向扫描结果。 */
export interface RedirectScan {
  /** 去掉重定向操作符与目标后的命令正文。 */
  readonly command: string;
  /** 重定向目标（不含 fd 复制与空设备）。 */
  readonly targets: readonly string[];
  /** 是否出现 heredoc；内容不可判读。 */
  readonly heredoc: boolean;
  /** 是否出现文件输出重定向；出现时该段至少是 `workspace-write`。 */
  readonly hasOutput: boolean;
  /** 重定向目标是否为进程替换 `>(` / `<(`；写端可以是任意命令，无法静态归因。 */
  readonly processSubstitution: boolean;
  /** 扫描过程中是否遇到未闭合引号或悬挂转义。 */
  readonly malformed: boolean;
}

/**
 * 引号与转义感知分段：按引号外的 `&&` `||` `;` `|` `&` 与换行拆分，并检测命令替换、子 shell 与变量展开。
 * POSIX 处理 `\` 转义（`'` 内不转义），PowerShell 处理反引号 `` ` `` 与双写引号转义，防止 `\"'` 类失步绕过。
 * 遇到未闭合引号、悬挂转义或命令/进程替换时返回 `undefined`（fail-closed）。
 */
export function splitSegments(
  command: string,
  powershell = false,
): ShellCommandSegment[] | undefined {
  const segments: ShellCommandSegment[] = [];
  let current = '';
  let hadDollar = false;
  let hadSubshell = false;
  let quote: '"' | "'" | undefined;
  let hasContent = false;
  const flush = (): void => {
    if (!hasContent && current.trim() === '' && !hadDollar && !hadSubshell) return;
    segments.push({ text: current, hadSubstitution: false, hadDollar, hadSubshell });
    current = '';
    hadDollar = false;
    hadSubshell = false;
    hasContent = false;
  };
  for (let index = 0; index < command.length; index++) {
    const character = command[index]!;
    if (quote === "'") {
      if (powershell && character === "'" && command[index + 1] === "'") {
        current += "''";
        index++;
        continue;
      }
      if (character === "'") quote = undefined;
      current += character;
      continue;
    }
    if (quote === '"') {
      if (!powershell && character === '\\') {
        const next = command[index + 1];
        if (next === undefined) return undefined;
        current += character + next;
        index++;
        continue;
      }
      if (powershell && character === '`') {
        const next = command[index + 1];
        if (next === undefined) return undefined;
        current += character + next;
        index++;
        continue;
      }
      if (powershell && character === '"' && command[index + 1] === '"') {
        current += '""';
        index++;
        continue;
      }
      if (character === '"') {
        quote = undefined;
        current += character;
        continue;
      }
      if (!powershell && character === '`') return undefined;
      if (character === '$') {
        const next = command[index + 1];
        if (next === '(' || (!powershell && next === '{')) return undefined;
        hadDollar = true;
      }
      current += character;
      continue;
    }
    if (!powershell && character === '\\') {
      const next = command[index + 1];
      if (next === undefined) return undefined;
      current += character + next;
      hasContent = true;
      index++;
      continue;
    }
    if (powershell && character === '`') {
      const next = command[index + 1];
      if (next === undefined) return undefined;
      current += character + next;
      hasContent = true;
      index++;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      current += character;
      hasContent = true;
      continue;
    }
    if (character === '$') {
      const next = command[index + 1];
      if (next === '(' || next === '{') return undefined;
      hadDollar = true;
      current += character;
      hasContent = true;
      continue;
    }
    // 进程替换 `<(` / `>(` 的内容不在本进程词法可判读范围（写端可以是任意命令），按 unknown 询问。
    if (
      character === '`' ||
      (character === '<' && command[index + 1] === '(') ||
      (character === '>' && command[index + 1] === '(')
    )
      return undefined;
    // 子 shell 分组 `(` / `)` 或花括号块会改变作用域边界，分类器侧按 hadSubshell 归 unknown，
    // 但保留分段正文供 findProtectedShellTargets 继续提取可识别的硬禁区写目标。
    if (character === '(' || character === ')') {
      hadSubshell = true;
      current += character;
      hasContent = true;
      continue;
    }
    if (character === '>' || character === '<') {
      current += character;
      hasContent = true;
      while (index + 1 < command.length && /[<>&0-9]/.test(command[index + 1]!))
        current += command[++index];
      continue;
    }
    if (character === '&' && command[index + 1] === '&') {
      flush();
      index++;
      continue;
    }
    if (character === '|' && command[index + 1] === '|') {
      flush();
      index++;
      continue;
    }
    if (character === ';' || character === '|' || character === '&' || character === '\n') {
      flush();
      continue;
    }
    if (character !== ' ' && character !== '\t') hasContent = true;
    current += character;
  }
  if (quote !== undefined) return undefined;
  flush();
  return segments;
}

/**
 * 引号与转义感知分词；引号不闭合或尾随孤立转义返回 `undefined`。
 * 相邻引号与非引号片段拼接为同一单词（如 `"."env` → `.env`），仅在引号外空白处切词。
 */
export function splitWords(text: string, powershell = false): string[] | undefined {
  const words: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let started = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (quote === "'") {
      if (powershell && character === "'" && text[index + 1] === "'") {
        current += "'";
        started = true;
        index++;
        continue;
      }
      if (character === "'") {
        quote = undefined;
      } else {
        current += character;
        started = true;
      }
      continue;
    }
    if (quote === '"') {
      if (!powershell && character === '\\') {
        const next = text[index + 1];
        if (next === undefined) return undefined;
        current += '"\\$`'.includes(next) ? next : `\\${next}`;
        started = true;
        index++;
        continue;
      }
      if (powershell && character === '`') {
        const next = text[index + 1];
        if (next === undefined) return undefined;
        current += next;
        started = true;
        index++;
        continue;
      }
      if (powershell && character === '"' && text[index + 1] === '"') {
        current += '"';
        started = true;
        index++;
        continue;
      }
      if (character === '"') {
        quote = undefined;
      } else {
        current += character;
        started = true;
      }
      continue;
    }
    if (!powershell && character === '\\') {
      const next = text[index + 1];
      if (next === undefined) return undefined;
      current += next;
      started = true;
      index++;
      continue;
    }
    if (powershell && character === '`') {
      const next = text[index + 1];
      if (next === undefined) return undefined;
      current += next;
      started = true;
      index++;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    if (character === ' ' || character === '\t') {
      if (started) words.push(current);
      current = '';
      started = false;
      continue;
    }
    current += character;
    started = true;
  }
  if (quote !== undefined) return undefined;
  if (started) words.push(current);
  return words;
}

/**
 * 扫描引号外的重定向，返回命令正文与目标。
 * 目标里的变量、`~`、命令替换由调用方按 `unknown` 处理；这里按解释器规则还原引号与转义。
 */
export function scanRedirections(text: string, powershell = false): RedirectScan {
  let command = '';
  const targets: string[] = [];
  let heredoc = false;
  let hasOutput = false;
  let processSubstitution = false;
  let malformed = false;
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (quote === "'") {
      if (powershell && character === "'" && text[index + 1] === "'") {
        command += "''";
        index++;
        continue;
      }
      if (character === "'") quote = undefined;
      command += character;
      continue;
    }
    if (quote === '"') {
      if ((!powershell && character === '\\') || (powershell && character === '`')) {
        const next = text[index + 1];
        if (next === undefined) {
          malformed = true;
          break;
        }
        command += character + next;
        index++;
        continue;
      }
      if (powershell && character === '"' && text[index + 1] === '"') {
        command += '""';
        index++;
        continue;
      }
      if (character === '"') quote = undefined;
      command += character;
      continue;
    }
    if ((!powershell && character === '\\') || (powershell && character === '`')) {
      const next = text[index + 1];
      if (next === undefined) {
        malformed = true;
        break;
      }
      command += character + next;
      index++;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      command += character;
      continue;
    }
    if (character !== '>' && character !== '<') {
      command += character;
      continue;
    }
    if (text[index + 1] === '(') {
      processSubstitution = true;
      index++;
      continue;
    }
    if (character === '<' && text[index + 1] === '<') {
      heredoc = true;
      index++;
      continue;
    }
    // 吃掉 `>>`、`2>`、`&>`、`>|`，以及 fd 复制 `2>&1` 的操作符部分。
    while (index + 1 < text.length && /[>&|]/.test(text[index + 1]!)) index++;
    // 去掉紧邻操作符的 fd 数字（如 `2>` 的 2）。
    if (/\d$/.test(command) && (command.length === 1 || /\s/.test(command[command.length - 2]!)))
      command = command.slice(0, -1);
    // 操作符与目标之间可以有空白（`> out.txt`）。
    while (index + 1 < text.length && (text[index + 1] === ' ' || text[index + 1] === '\t'))
      index++;
    let target = '';
    let targetQuote: '"' | "'" | undefined;
    while (index + 1 < text.length) {
      const next = text[index + 1]!;
      if (targetQuote === "'") {
        if (powershell && next === "'" && text[index + 2] === "'") {
          target += "'";
          index += 2;
          continue;
        }
        if (next === "'") targetQuote = undefined;
        else target += next;
        index++;
        continue;
      }
      if (targetQuote === '"') {
        if (!powershell && next === '\\') {
          const escaped = text[index + 2];
          if (escaped === undefined) {
            malformed = true;
            index++;
            break;
          }
          target += '"\\$`'.includes(escaped) ? escaped : `\\${escaped}`;
          index += 2;
          continue;
        }
        if (powershell && next === '`') {
          const escaped = text[index + 2];
          if (escaped === undefined) {
            malformed = true;
            index++;
            break;
          }
          target += escaped;
          index += 2;
          continue;
        }
        if (powershell && next === '"' && text[index + 2] === '"') {
          target += '"';
          index += 2;
          continue;
        }
        if (next === '"') targetQuote = undefined;
        else target += next;
        index++;
        continue;
      }
      if (!powershell && next === '\\') {
        const escaped = text[index + 2];
        if (escaped === undefined) {
          malformed = true;
          index++;
          break;
        }
        target += escaped;
        index += 2;
        continue;
      }
      if (powershell && next === '`') {
        const escaped = text[index + 2];
        if (escaped === undefined) {
          malformed = true;
          index++;
          break;
        }
        target += escaped;
        index += 2;
        continue;
      }
      if (next === '"' || next === "'") {
        targetQuote = next;
        index++;
        continue;
      }
      if (/[\s|&;<>]/.test(next)) break;
      target += next;
      index++;
    }
    if (targetQuote !== undefined) malformed = true;
    // `2>&1` / `>&2` 是 fd 复制，`/dev/null` 与 `$null` 是空设备，都不构成文件写入。
    const sink = /^(?:>|>>)?(?:nul|\$null|\/dev\/null)$/i.test(target);
    if (target.startsWith('(')) processSubstitution = true;
    if (target !== '' && !target.startsWith('&') && !/^\d+$/.test(target) && !sink) {
      targets.push(target);
      if (character === '>') hasOutput = true;
    }
    command += ' ';
  }
  if (quote !== undefined) malformed = true;
  return { command, targets, heredoc, hasOutput, processSubstitution, malformed };
}

/** 剥离段内引号外的重定向操作符与目标；遇到 heredoc、进程替换或格式错误返回 `undefined`。 */
export function stripRedirections(text: string, powershell = false): string | undefined {
  const scan = scanRedirections(text, powershell);
  if (scan.heredoc || scan.processSubstitution || scan.malformed) return undefined;
  return scan.command;
}

/** 将 PowerShell `-Param:Value` 冒号绑定语法展开为独立选项与参数值，防止路径值因 `-` 前缀漏检。 */
export function expandPowerShellColonArgs(words: readonly string[]): string[] {
  const expanded: string[] = [];
  for (const word of words) {
    const colonMatch = /^(-[A-Za-z][A-Za-z0-9-]*):([\s\S]+)$/.exec(word);
    if (colonMatch) {
      expanded.push(colonMatch[1]!, colonMatch[2]!);
    } else {
      expanded.push(word);
    }
  }
  return expanded;
}

/** 解析包管理器选项、目录切换目标、多包标志与首个子命令；选项缺值时返回 `'unknown'`。 */
export function parsePackageManagerInvocation(
  words: readonly string[],
): { subcommand?: string; directories: string[]; multiWorkspace: boolean } | 'unknown' {
  const directories: string[] = [];
  let multiWorkspace = false;
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (word.startsWith('-')) {
      const eq = word.indexOf('=');
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (PACKAGE_MULTI_MANIFEST_FLAGS.has(flag)) multiWorkspace = true;
      if (PACKAGE_DIR_FLAGS.has(flag)) {
        const val = eq > 0 ? word.slice(eq + 1) : words[++index];
        if (!val) return 'unknown';
        directories.push(val);
        continue;
      }
      if (word.startsWith('-C') && word.length > 2) {
        directories.push(word.slice(2));
        continue;
      }
      if (eq === -1 && PACKAGE_VALUE_FLAGS.has(flag)) {
        if (words[index + 1] === undefined) return 'unknown';
        index++;
      }
      continue;
    }
    return { subcommand: word.toLowerCase(), directories, multiWorkspace };
  }
  return { directories, multiWorkspace };
}

/** 校验前导 `KEY=VALUE` 环境变量赋值：禁止加载器/PATH 劫持键与含路径或命令分隔符的取值静默放行。 */
export function isSafeEnvAssignment(assignment: string): boolean {
  const eq = assignment.indexOf('=');
  if (eq <= 0) return false;
  const key = assignment.slice(0, eq);
  const upper = key.toUpperCase();
  const value = assignment.slice(eq + 1);
  if (
    DANGEROUS_ENV_KEYS.has(upper) ||
    upper.startsWith('GIT_') ||
    upper.startsWith('NPM_CONFIG_') ||
    upper.startsWith('YARN_') ||
    upper.startsWith('PNPM_')
  ) {
    return false;
  }
  if (/[\\/~$`{};:<>|&()\s]/.test(value)) return false;
  return true;
}

/**
 * 解析命令参数路径：PowerShell（含 Linux/macOS 上的跨平台 `pwsh`）与 Windows 宿主都把 `\`
 * 视为目录分隔符，因此在交给 `path.resolve` 前先将 `\` 归一为 `/`；非 win32 主机遇到盘符绝对路径
 * （如 `C:\outside`）时返回根外哨兵，避免被 `path.posix.resolve` 当成相对子目录拼入工作区。
 */
export function resolveShellPath(cwd: string, target: string, powershell = false): string {
  if (powershell || process.platform === 'win32') {
    const normalizedCwd = cwd.replace(/\\/g, '/');
    const normalizedTarget = target.replace(/\\/g, '/');
    if (process.platform !== 'win32' && /^[A-Za-z]:\//.test(normalizedTarget)) {
      return `/__kpbl_win32_drive__/${normalizedTarget}`;
    }
    return path.resolve(normalizedCwd, normalizedTarget);
  }
  return path.resolve(cwd, target);
}

/** 去掉路径前缀取小写程序名；空词或以 `-` 开头（缺程序名）返回 `undefined`。 */
export function baseName(word: string | undefined): string | undefined {
  if (word === undefined || word === '' || word.startsWith('-')) return undefined;
  const normalised = word.replace(/\\/g, '/');
  const name = normalised.slice(normalised.lastIndexOf('/') + 1).toLowerCase();
  return name === '' ? undefined : name;
}
