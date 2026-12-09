import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.kapibala',
  '.turbo',
  '.tsup',
  '.workbuddy',
]);

// 仅忽略桌面端受管构建与 Playwright 测试产物目录，避免同名源码子目录被全局静默跳过。
const IGNORED_RELATIVE_DIRS = new Set([
  'packages/desktop/out',
  'packages/desktop/test-results',
  'packages/desktop/playwright-report',
  'packages/desktop/icons-check-out',
]);

const SKIPPED_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.pdf',
  '.lock',
  '.dmg',
  '.asar',
  '.node',
  '.pdb',
  '.zip',
]);

const SKIPPED_BASENAMES = new Set(['pnpm-lock.yaml']);

/** 仅允许精确匹配的文档占位符、Slug 与既定测试夹具，严禁子串宽容放行。 */
const ALLOWED_EXACT_PLACEHOLDERS = new Set([
  'sk-***',
  'sk-xxx',
  'sk-...',
  'sk-your-key',
  'sk-placeholder',
  'sk-test',
  'sk-********************',
  'sk-xxxxxxxx',
  // 设计文件名 slug 里天然含 `sk-panel-and-composer-status`（task-panel...），
  // 与密钥特征同形；只放行这一整段文档 slug，其余 `sk-` 长串仍照常拦截。
  'sk-panel-and-composer-status',
  // 既有单测脱敏夹具固定值；任何携带高熵后缀或中间夹带 `sk-test` 的真实密钥仍会被拦截。
  'sk-test-1234567890abcdef',
  'sk-test-should-not-leak',
]);

/** 仅匹配整串均为重复脱敏占位符的形态（如 `sk-***`、`sk-xxxxxxxx`、`sk-...`）。 */
const ANCHORED_MASK_PLACEHOLDER_RE = /^sk-(?:\*{3,}|x{3,}|\.{3,})$/i;

/** 合并后的单次文件扫描正则：优先匹配 `sk-ant-`，再匹配通用 `sk-` 与 Gemini `AIza`。 */
const COMBINED_SECRET_REGEX =
  /sk-ant-[a-zA-Z0-9_-]{20,}|sk-[a-zA-Z0-9_-]{20,}|AIza[0-9A-Za-z-_]{35}/g;

/** 单条疑似凭据泄露记录。 */
export interface SecretViolation {
  readonly file: string;
  readonly line: number;
  readonly match: string;
  readonly name: string;
}

/**
 * 判定命中串是否为受控占位符。
 *
 * 前置约束：仅允许精确白名单或整串锚定的纯脱敏占位符，禁止子串包含判定，
 * 避免真实 API Key 中偶然或刻意夹带 `sk-test` 等片段绕过扫描。
 */
export function isPlaceholder(matched: string): boolean {
  return ALLOWED_EXACT_PLACEHOLDERS.has(matched) || ANCHORED_MASK_PLACEHOLDER_RE.test(matched);
}

function classifySecretMatch(matched: string): string {
  if (matched.startsWith('sk-ant-')) return 'Anthropic API Key';
  if (matched.startsWith('AIza')) return 'Google Gemini API Key';
  return 'OpenAI/DeepSeek API Key';
}

function computeLineNumber(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * 对单个文本文件内容执行合并正则扫描，仅在命中非占位符凭据时计算行号并脱敏返回。
 */
export function scanContent(filePath: string, content: string): SecretViolation[] {
  COMBINED_SECRET_REGEX.lastIndex = 0;
  const violations: SecretViolation[] = [];
  for (const match of content.matchAll(COMBINED_SECRET_REGEX)) {
    const token = match[0];
    if (isPlaceholder(token)) continue;
    violations.push({
      file: filePath,
      line: computeLineNumber(content, match.index ?? 0),
      match: `${token.slice(0, 7)}***${token.slice(-4)}`,
      name: classifySecretMatch(token),
    });
  }
  return violations;
}

function shouldSkipRelativePath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll('\\', '/');
  const segments = normalized.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    if (IGNORED_DIRS.has(segments[i]!)) return true;
  }
  for (const ignoredRel of IGNORED_RELATIVE_DIRS) {
    if (normalized === ignoredRel || normalized.startsWith(`${ignoredRel}/`)) return true;
  }
  const baseName = segments.at(-1) ?? '';
  if (SKIPPED_BASENAMES.has(baseName)) return true;
  const ext = path.extname(baseName).toLowerCase();
  return SKIPPED_EXTENSIONS.has(ext);
}

function listCandidateFilesViaGit(rootDir: string): string[] | undefined {
  try {
    const raw = execFileSync('git', ['ls-files', '-z'], {
      cwd: rootDir,
      encoding: 'utf-8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const files: string[] = [];
    for (const rel of raw.split('\0')) {
      if (!rel || shouldSkipRelativePath(rel)) continue;
      files.push(path.join(rootDir, rel));
    }
    return files;
  } catch {
    return undefined;
  }
}

function walkDirectoryFallback(rootDir: string, dir: string, out: string[]): void {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    const relativePath = path.relative(rootDir, fullPath).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      if (IGNORED_RELATIVE_DIRS.has(relativePath)) continue;
      walkDirectoryFallback(rootDir, fullPath, out);
    } else if (entry.isFile()) {
      if (shouldSkipRelativePath(relativePath)) continue;
      out.push(fullPath);
    }
  }
}

/** 扫描仓库候选源码与配置文件中的疑似真实 API Key，优先使用 `git ls-files -z` 加速枚举。 */
export function scanRepository(rootDir: string): SecretViolation[] {
  const files =
    listCandidateFilesViaGit(rootDir) ??
    (() => {
      const collected: string[] = [];
      walkDirectoryFallback(rootDir, rootDir, collected);
      return collected;
    })();
  const violations: SecretViolation[] = [];
  for (const fullPath of files) {
    try {
      const content = fs.readFileSync(fullPath, 'utf-8');
      if (!content.includes('sk-') && !content.includes('AIza')) continue;
      violations.push(...scanContent(fullPath, content));
    } catch {
      // 文件已删除或不可按 UTF-8 读取时跳过
    }
  }
  return violations;
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const rootDir = process.cwd();
  const leaks = scanRepository(rootDir);

  if (leaks.length > 0) {
    console.error(
      '\n\x1b[31m⛔ [安全检查失败] 检测到疑似真实 API Key，严禁提交包含凭据的代码！\x1b[0m\n',
    );
    for (const leak of leaks) {
      console.error(`  ❌ 文件: ${leak.file}:${leak.line}`);
      console.error(`     类型: ${leak.name}`);
      console.error(`     脱敏内容: ${leak.match}\n`);
    }
    console.error(
      '请使用环境变量 (如 DEEPSEEK_API_KEY) 或占位符 (sk-placeholder / sk-***)，切勿在代码或配置文件中硬编码真实 Key。\n',
    );
    process.exit(1);
  } else {
    console.log('\x1b[32m✔ [Security] 代码库安全扫描完成，未发现任何泄露的 API Key。\x1b[0m');
  }
}
