/**
 * @fileoverview `.worktreeinclude` 规则解析与被忽略常规文件安全拷贝器。
 *
 * 安全与性能边界：
 * - 仅拷贝同时满足「命中 `.worktreeinclude` 规则」且「在主仓被 Git 忽略（`git check-ignore` 确认）」的常规文件；
 * - 严禁跟随或拷贝任何符号链接（`lstatSync().isFile()`），防止通过软链把主仓外敏感文件带入工作树；
 * - 严格执行单文件 ≤ 8 MiB、总计 ≤ 32 MiB 硬预算，且使用 `COPYFILE_EXCL | COPYFILE_FICLONE` 零覆盖写时复制；
 * - 默认跳过 `.git`、`.kapibala` 以及未在 `.worktreeinclude` 中显式提及的 `node_modules` 子树，避免遍历数万依赖文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import { isPathInside } from '@kiturone/kapibala';
import { runWorktreeGit, splitNulStrings } from './git-exec.js';
import {
  MAX_GIT_LINK_READ_BYTES,
  MAX_WORKTREE_INCLUDE_FILE_BYTES,
  MAX_WORKTREE_INCLUDE_TOTAL_BYTES,
} from './types.js';

interface CompiledIncludeRule {
  readonly negated: boolean;
  readonly dirOnly: boolean;
  readonly match: (value: string) => boolean;
  readonly basenameOnly: boolean;
}

/**
 * 若 `<projectRoot>/.worktreeinclude` 存在且为常规文件，按规则将主仓中被 Git 忽略的匹配常规文件拷贝到新建工作树。
 *
 * @returns 实际成功拷贝的相对路径（正斜杠）有序列表。
 */
export async function copyWorktreeIncludeFiles(options: {
  readonly projectRoot: string;
  readonly worktreePath: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}): Promise<string[]> {
  const includeFilePath = path.join(options.projectRoot, '.worktreeinclude');
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(includeFilePath);
  } catch {
    return [];
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GIT_LINK_READ_BYTES) {
    return [];
  }

  const rawText = fs.readFileSync(includeFilePath, 'utf8');
  const { rules, mentionsNodeModules } = parseWorktreeInclude(rawText);
  if (rules.length === 0) {
    return [];
  }

  const candidateRelPaths: string[] = [];
  walkMatchingRegularFiles({
    rootDir: options.projectRoot,
    relDir: '',
    rules,
    skipNodeModules: !mentionsNodeModules,
    out: candidateRelPaths,
  });

  if (candidateRelPaths.length === 0) {
    return [];
  }

  // 经主仓 `git check-ignore` 精确筛出真正被 Git 忽略且未跟踪的路径。
  const checkRes = await runWorktreeGit({
    cwd: options.projectRoot,
    args: ['check-ignore', '-z', '--stdin'],
    input: Buffer.from(`${candidateRelPaths.join('\0')}\0`, 'utf8'),
    baseEnv: options.baseEnv,
    allowedExitCodes: [0, 1],
  });
  if (checkRes.exitCode !== 0 || checkRes.stdout.length === 0) {
    return [];
  }

  const ignoredConfirmed = Array.from(new Set(splitNulStrings(checkRes.stdout))).sort();
  const copied: string[] = [];
  let totalCopiedBytes = 0;
  const copyFlags = fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE;

  for (const relPath of ignoredConfirmed) {
    if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath)) continue;
    const segments = relPath.split('/').filter(Boolean);
    if (
      segments.length === 0 ||
      segments.some((seg) => {
        const cleanedLower = seg.replace(/[. ]+$/, '').toLowerCase();
        return (
          seg === '.' || seg === '..' || cleanedLower === '.git' || cleanedLower === '.kapibala'
        );
      })
    ) {
      continue;
    }

    const srcFull = path.join(options.projectRoot, ...segments);
    let srcStat: fs.Stats;
    try {
      srcStat = fs.lstatSync(srcFull);
    } catch {
      continue;
    }
    if (!srcStat.isFile()) continue;
    if (srcStat.size > MAX_WORKTREE_INCLUDE_FILE_BYTES) continue;
    if (totalCopiedBytes + srcStat.size > MAX_WORKTREE_INCLUDE_TOTAL_BYTES) continue;

    const destFull = path.join(options.worktreePath, ...segments);
    if (!isPathInside(options.worktreePath, destFull)) continue;
    if (hasSymlinkParentInWorktree(options.worktreePath, segments)) continue;

    // 显式使用 lstatSync 检测目标是否已存在（含指向不存在目标的悬空符号链接：existsSync 为 false 但 lstatSync 成功），避免穿透写入或异常中止。
    try {
      fs.lstatSync(destFull);
      continue;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        continue;
      }
    }

    fs.mkdirSync(path.dirname(destFull), { recursive: true });
    try {
      fs.copyFileSync(srcFull, destFull, copyFlags);
      totalCopiedBytes += srcStat.size;
      copied.push(segments.join('/'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        continue;
      }
      throw err;
    }
  }

  return copied;
}

function hasSymlinkParentInWorktree(worktreePath: string, segments: readonly string[]): boolean {
  let current = worktreePath;
  for (let i = 0; i < segments.length - 1; i++) {
    current = path.join(current, segments[i]!);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      return true;
    }
  }
  return false;
}

function walkMatchingRegularFiles(options: {
  readonly rootDir: string;
  readonly relDir: string;
  readonly rules: readonly CompiledIncludeRule[];
  readonly skipNodeModules: boolean;
  readonly out: string[];
}): void {
  const currentFull = options.relDir ? path.join(options.rootDir, options.relDir) : options.rootDir;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(currentFull, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const lowerName = entry.name.replace(/[. ]+$/, '').toLowerCase();
    if (lowerName === '.git' || lowerName === '.kapibala') continue;
    if (options.skipNodeModules && lowerName === 'node_modules') continue;
    if (entry.isSymbolicLink()) continue;

    const relPosix = options.relDir ? `${options.relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      walkMatchingRegularFiles({
        rootDir: options.rootDir,
        relDir: relPosix,
        rules: options.rules,
        skipNodeModules: options.skipNodeModules,
        out: options.out,
      });
    } else if (entry.isFile()) {
      if (matchesIncludeRules(relPosix, options.rules)) {
        options.out.push(relPosix);
      }
    }
  }
}

function matchesIncludeRules(relPosix: string, rules: readonly CompiledIncludeRule[]): boolean {
  const basename = path.posix.basename(relPosix);
  const ancestorDirs: string[] = [];
  const parts = relPosix.split('/');
  for (let i = 1; i < parts.length; i++) {
    ancestorDirs.push(parts.slice(0, i).join('/'));
  }

  let included = false;
  for (const rule of rules) {
    let matched = false;
    if (rule.dirOnly) {
      matched = ancestorDirs.some((dir) =>
        rule.basenameOnly ? rule.match(path.posix.basename(dir)) : rule.match(dir),
      );
    } else if (rule.basenameOnly) {
      matched =
        rule.match(basename) || ancestorDirs.some((dir) => rule.match(path.posix.basename(dir)));
    } else {
      matched = rule.match(relPosix) || ancestorDirs.some((dir) => rule.match(dir));
    }

    if (matched) {
      included = !rule.negated;
    }
  }
  return included;
}

function parseWorktreeInclude(raw: string): {
  readonly rules: CompiledIncludeRule[];
  readonly mentionsNodeModules: boolean;
} {
  const rules: CompiledIncludeRule[] = [];
  let mentionsNodeModules = false;

  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.replace(/(?<!\\)\s+$/, '').replace(/\\ /g, ' ');
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('\\#') || line.startsWith('\\!')) {
      line = line.slice(1);
    }

    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1);
    }
    if (!line) continue;

    if (line.toLowerCase().includes('node_modules')) {
      mentionsNodeModules = true;
    }

    let dirOnly = false;
    if (line.endsWith('/')) {
      dirOnly = true;
      line = line.replace(/\/+$/, '');
    }
    if (!line) continue;

    const anchored = line.startsWith('/');
    if (anchored) {
      line = line.replace(/^\/+/, '');
    }

    const hasInternalSlash = line.includes('/');
    const basenameOnly = !anchored && !hasInternalSlash;
    const match = compileGlobMatcher(line, anchored || hasInternalSlash);
    rules.push({ negated, dirOnly, match, basenameOnly });
  }

  return { rules, mentionsNodeModules };
}

type GlobToken =
  | { readonly kind: 'globstar_slash' }
  | { readonly kind: 'globstar' }
  | { readonly kind: 'star' }
  | { readonly kind: 'question' }
  | { readonly kind: 'class'; readonly negated: boolean; readonly test: (ch: string) => boolean }
  | { readonly kind: 'literal'; readonly ch: string };

/**
 * 将单行 `.worktreeinclude` 通配模式编译为无回溯 O(N*M) 匹配函数。
 *
 * 相比 `new RegExp`：杜绝连续多段双星号通配符引发的 ReDoS，并在 `[z-a]` / `[a-\]` 等非法字符类时
 * 退化为字面匹配而非抛 `SyntaxError` 中断工作树创建。
 */
function compileGlobMatcher(pattern: string, anchoredToRoot: boolean): (value: string) => boolean {
  const tokens = tokenizeGlob(pattern);
  return (value: string): boolean => {
    if (anchoredToRoot) {
      return matchTokens(tokens, value, 0);
    }
    if (matchTokens(tokens, value, 0)) {
      return true;
    }
    for (let idx = 0; idx < value.length; idx += 1) {
      if (value[idx] === '/' && matchTokens(tokens, value, idx + 1)) {
        return true;
      }
    }
    return false;
  };
}

function tokenizeGlob(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        while (pattern[i] === '*') i += 1;
        if (pattern[i] === '/') {
          i += 1;
          const prev = tokens[tokens.length - 1];
          if (prev?.kind !== 'globstar_slash' && prev?.kind !== 'globstar') {
            tokens.push({ kind: 'globstar_slash' });
          }
        } else if (tokens[tokens.length - 1]?.kind !== 'globstar') {
          tokens.push({ kind: 'globstar' });
        }
        continue;
      }
      if (
        tokens[tokens.length - 1]?.kind !== 'star' &&
        tokens[tokens.length - 1]?.kind !== 'globstar'
      ) {
        tokens.push({ kind: 'star' });
      }
      i += 1;
      continue;
    }
    if (ch === '?') {
      tokens.push({ kind: 'question' });
      i += 1;
      continue;
    }
    if (ch === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close > i + 1) {
        const parsed = parseCharClass(pattern.slice(i + 1, close));
        if (parsed) {
          tokens.push(parsed);
          i = close + 1;
          continue;
        }
      }
    }
    tokens.push({ kind: 'literal', ch });
    i += 1;
  }
  return tokens;
}

function parseCharClass(inner: string): GlobToken | undefined {
  let idx = 0;
  let negated = false;
  if (inner[0] === '!' || inner[0] === '^') {
    negated = true;
    idx = 1;
  }
  if (idx >= inner.length) {
    return undefined;
  }
  const chars = new Set<string>();
  const ranges: Array<readonly [number, number]> = [];
  while (idx < inner.length) {
    const current = inner[idx]!;
    if (idx + 2 < inner.length && inner[idx + 1] === '-') {
      const start = current.charCodeAt(0);
      const end = inner[idx + 2]!.charCodeAt(0);
      if (start > end) {
        // 非法逆序范围（如 `[z-a]`）：退化为按字面 `[` 处理，不抛异常。
        return undefined;
      }
      ranges.push([start, end]);
      idx += 3;
      continue;
    }
    chars.add(current);
    idx += 1;
  }
  return {
    kind: 'class',
    negated,
    test: (ch: string) => {
      if (ch === '/') return false;
      const code = ch.charCodeAt(0);
      let hit = chars.has(ch);
      if (!hit) {
        for (const [start, end] of ranges) {
          if (code >= start && code <= end) {
            hit = true;
            break;
          }
        }
      }
      return negated ? !hit : hit;
    },
  };
}

function matchTokens(tokens: readonly GlobToken[], value: string, startOffset: number): boolean {
  const n = value.length - startOffset;
  let prev = new Uint8Array(n + 1);
  prev[0] = 1;

  for (const token of tokens) {
    const next = new Uint8Array(n + 1);
    switch (token.kind) {
      case 'globstar': {
        let seen = false;
        for (let j = 0; j <= n; j += 1) {
          if (prev[j] === 1) seen = true;
          if (seen) next[j] = 1;
        }
        break;
      }
      case 'globstar_slash': {
        // 匹配零个或多个以 `/` 结尾的路径段：`(?:.*/)?`
        let seen = false;
        for (let j = 0; j <= n; j += 1) {
          if (prev[j] === 1) {
            next[j] = 1;
            seen = true;
          }
          if (seen && j < n && value[startOffset + j] === '/') {
            next[j + 1] = 1;
          }
        }
        break;
      }
      case 'star': {
        let active = false;
        for (let j = 0; j <= n; j += 1) {
          if (prev[j] === 1) active = true;
          if (active) next[j] = 1;
          if (j < n && value[startOffset + j] === '/') {
            active = false;
          }
        }
        break;
      }
      case 'question': {
        for (let j = 0; j < n; j += 1) {
          if (prev[j] === 1 && value[startOffset + j] !== '/') {
            next[j + 1] = 1;
          }
        }
        break;
      }
      case 'class': {
        for (let j = 0; j < n; j += 1) {
          if (prev[j] === 1 && token.test(value[startOffset + j]!)) {
            next[j + 1] = 1;
          }
        }
        break;
      }
      case 'literal': {
        for (let j = 0; j < n; j += 1) {
          if (prev[j] === 1 && value[startOffset + j] === token.ch) {
            next[j + 1] = 1;
          }
        }
        break;
      }
    }
    prev = next;
  }

  return prev[n] === 1;
}
