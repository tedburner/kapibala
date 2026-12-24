import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));

/** 事故账本允许声明的最早拦截层级枚举（从早到晚）。 */
export const INCIDENT_LAYERS = new Set([
  'write-time',
  'check',
  'unit',
  'compat',
  'desktop-e2e',
  'soak',
  'review',
  'field',
] as const);

/** 事故账本单条校验违规项。 */
export interface IncidentViolation {
  readonly line: number;
  readonly id: string;
  readonly message: string;
}

/** 事故账本解析后的行结构。 */
export interface IncidentRow {
  readonly line: number;
  readonly id: string;
  readonly reported: string;
  readonly symptom: string;
  readonly introduced: string;
  readonly fixed: string;
  readonly layer: string;
  readonly caughtBy: readonly string[];
}

const ID_PATTERN = /^I-\d{2,}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SHA_PATTERN = /^[0-9a-f]{7,40}$/;

/** 剥离单元格两端的反引号与空白，兼容 `sha` 与裸 sha 两种写法。 */
function stripCodeTicks(cell: string): string {
  const trimmed = cell.trim();
  if (trimmed.startsWith('`') && trimmed.endsWith('`') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** 从 `Caught by` 单元格提取所有反引号包裹的捕获者标识（文件路径或测试名）。 */
function extractBacktickTokens(cell: string): string[] {
  const tokens: string[] = [];
  const regex = /`([^`]+)`/g;
  let match = regex.exec(cell);
  while (match !== null) {
    const value = match[1]?.trim();
    if (value) tokens.push(value);
    match = regex.exec(cell);
  }
  return tokens;
}

/**
 * 解析 `docs/incidents.md` 中的 Markdown 事故表。
 * 仅读取 `## Incidents` 段落之后的数据行，跳过表头与分隔行。
 */
export function parseIncidentsMarkdown(content: string): IncidentRow[] {
  const lines = content.split(/\r?\n/);
  const rows: IncidentRow[] = [];
  let inSection = false;
  let seenSeparator = false;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (trimmed === '## Incidents') {
      inSection = true;
      seenSeparator = false;
      continue;
    }
    if (inSection && trimmed.startsWith('## ')) {
      break;
    }
    if (!inSection || !trimmed.startsWith('|')) continue;
    if (/^\|[\s-:|]+\|$/.test(trimmed)) {
      seenSeparator = true;
      continue;
    }
    if (!seenSeparator) continue;

    const cells = trimmed
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
    if (cells.length < 7) continue;

    rows.push({
      line: i + 1,
      id: cells[0] ?? '',
      reported: cells[1] ?? '',
      symptom: cells[2] ?? '',
      introduced: stripCodeTicks(cells[3] ?? ''),
      fixed: stripCodeTicks(cells[4] ?? ''),
      layer: stripCodeTicks(cells[5] ?? ''),
      caughtBy: extractBacktickTokens(cells[6] ?? ''),
    });
  }

  return rows;
}

/** 判断仓库是否为浅克隆；浅克隆 CI 仅校验哈希格式，完整历史校验提交真实存在。 */
function isShallowRepo(root: string): boolean {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out === 'true';
  } catch {
    return true;
  }
}

/** 校验指定 commit SHA 是否存在于当前 Git 对象库中。 */
function commitExists(root: string, sha: string): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

/** 递归收集仓库测试源码文本，用于验证非文件路径形式的测试名称 catcher 是否真实存在。 */
function collectTestCorpus(root: string): string {
  const chunks: string[] = [];
  const roots = [
    path.join(root, 'scripts', 'tests'),
    path.join(root, 'packages'),
    path.join(root, 'apps'),
  ];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'out') continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && /\.(?:test|spec)\.(?:ts|tsx|mts|js|mjs)$/.test(entry.name)) {
        chunks.push(fs.readFileSync(abs, 'utf8'));
      }
    }
  };
  for (const r of roots) walk(r);
  return chunks.join('\n');
}

/**
 * 校验事故账本内容。
 * 当 `verifyCommits` 为 true 且非浅克隆时，会验证非 `unknown`/`pending` 的 SHA 真实存在；
 * 每个 `Caught by` 项要么是仓库内存在的相对路径，要么能在测试文件中精确匹配到测试名。
 */
export function validateIncidents(
  content: string,
  options: {
    readonly root?: string;
    readonly verifyCommits?: boolean;
  } = {},
): IncidentViolation[] {
  const root = options.root ?? repositoryRoot;
  const rows = parseIncidentsMarkdown(content);
  const violations: IncidentViolation[] = [];
  const seenIds = new Set<string>();
  const shouldCheckGit = (options.verifyCommits ?? true) && !isShallowRepo(root);
  let testCorpus: string | null = null;

  for (const row of rows) {
    if (!ID_PATTERN.test(row.id)) {
      violations.push({
        line: row.line,
        id: row.id || '(empty)',
        message: `事故 ID 格式非法（应如 I-01）：${row.id}`,
      });
    } else if (seenIds.has(row.id)) {
      violations.push({
        line: row.line,
        id: row.id,
        message: `事故 ID 重复：${row.id}`,
      });
    } else {
      seenIds.add(row.id);
    }

    if (!DATE_PATTERN.test(row.reported)) {
      violations.push({
        line: row.line,
        id: row.id,
        message: `Reported 日期格式必须为 YYYY-MM-DD：${row.reported}`,
      });
    }

    if (!row.symptom) {
      violations.push({
        line: row.line,
        id: row.id,
        message: 'Symptom 不能为空',
      });
    }

    if (row.introduced !== 'unknown' && !SHA_PATTERN.test(row.introduced)) {
      violations.push({
        line: row.line,
        id: row.id,
        message: `Introduced 必须为 commit SHA 或 unknown：${row.introduced}`,
      });
    } else if (
      shouldCheckGit &&
      row.introduced !== 'unknown' &&
      !commitExists(root, row.introduced)
    ) {
      violations.push({
        line: row.line,
        id: row.id,
        message: `Introduced commit 不存在于仓库历史：${row.introduced}`,
      });
    }

    if (row.fixed !== 'pending' && !SHA_PATTERN.test(row.fixed)) {
      violations.push({
        line: row.line,
        id: row.id,
        message: `Fixed 必须为 commit SHA 或 pending：${row.fixed}`,
      });
    } else if (shouldCheckGit && row.fixed !== 'pending' && !commitExists(root, row.fixed)) {
      violations.push({
        line: row.line,
        id: row.id,
        message: `Fixed commit 不存在于仓库历史：${row.fixed}`,
      });
    }

    if (!INCIDENT_LAYERS.has(row.layer as never)) {
      violations.push({
        line: row.line,
        id: row.id,
        message: `Layer 不在允许枚举中：${row.layer}`,
      });
    }

    if (row.caughtBy.length === 0) {
      violations.push({
        line: row.line,
        id: row.id,
        message: 'Caught by 至少需要一个反引号包裹的测试文件、脚本路径或测试名',
      });
      continue;
    }

    for (const catcher of row.caughtBy) {
      const looksLikePath =
        catcher.includes('/') || /\.(?:ts|tsx|mts|js|mjs|cjs|sh|cmd|json|md)$/.test(catcher);
      const asPath = path.join(root, catcher);
      if (fs.existsSync(asPath)) continue;
      if (looksLikePath) {
        violations.push({
          line: row.line,
          id: row.id,
          message: `Caught by 指向的文件不存在：${catcher}`,
        });
        continue;
      }
      if (testCorpus === null) {
        testCorpus = collectTestCorpus(root);
      }
      if (!testCorpus.includes(catcher)) {
        violations.push({
          line: row.line,
          id: row.id,
          message: `Caught by 未命中任何仓库文件或测试名：${catcher}`,
        });
      }
    }
  }

  return violations;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  const incidentsPath = path.join(repositoryRoot, 'docs/incidents.md');
  if (!fs.existsSync(incidentsPath)) {
    console.error('✖ [incidents] 缺少 docs/incidents.md');
    process.exit(1);
  }
  const content = fs.readFileSync(incidentsPath, 'utf8');
  const violations = validateIncidents(content, { root: repositoryRoot });
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`✖ [incidents] docs/incidents.md:${v.line} (${v.id}) — ${v.message}`);
    }
    process.exit(1);
  }
  console.log('✔ [incidents] docs/incidents.md 事故账本校验通过。');
}
