import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));

/** 风险分级条目：按改动路径路由必须追加的验证门禁，而不是按改动者主观猜测。 */
export interface RiskTierDefinition {
  readonly id:
    | 'release'
    | 'ci'
    | 'protocol-compat'
    | 'desktop'
    | 'mobile-relay'
    | 'security-observability';
  readonly gate: string;
  readonly patterns: readonly string[];
}

/** 单个风险分级命中结果，保留触发它的全部改动路径以便核对。 */
export interface RiskTierMatch {
  readonly id: RiskTierDefinition['id'];
  readonly gate: string;
  readonly matchedFiles: readonly string[];
}

/**
 * 仓库路径到额外验证门禁的映射，按风险从高到低排列。
 * 单个文件允许同时命中多个 tier（例如桌面发版脚本同时触发 release 与 desktop），
 * 新增或重命名关键路径时由 `--self-check` 校验不会出现悬空模式。
 */
export const RISK_TIERS: readonly RiskTierDefinition[] = [
  {
    id: 'release',
    gate: 'pnpm verify:release-evidence 与 pnpm verify:soak:release；按 pnpm release 走统一发版门禁，推送先 main 后 refs/tags/v<版本号>',
    patterns: [
      '.github/workflows/release.yml',
      '.github/workflows/desktop-package.yml',
      'scripts/release.ts',
      'scripts/flow.ts',
      'scripts/flow-release-gate.ts',
      'scripts/desktop-package.ts',
      'scripts/check-release-evidence.ts',
    ],
  },
  {
    id: 'ci',
    gate: '核对精准推送 SHA 的 GitHub Actions 结论（不把 cancelled 当通过）；改动门禁脚本时先在已知坏样本上验红再验绿',
    patterns: [
      '.github/workflows/*',
      'scripts/check-*.ts',
      'scripts/risk-tier.ts',
      'scripts/verify-*.ts',
    ],
  },
  {
    id: 'protocol-compat',
    gate: 'pnpm verify:compat --prepare 与 pnpm check-protocol-contract；验证跨版本客户端/宿主 stdio 与 socket 协议兼容',
    patterns: [
      'packages/protocol/**',
      'packages/host/src/protocol/**',
      'packages/client/**',
      'packages/cli/src/protocol/**',
    ],
  },
  {
    id: 'desktop',
    gate: 'pnpm verify:desktop（含打包/类型/桌面门禁/Playwright E2E）；涉及时序或交互改动额外跑 pnpm e2e:desktop:repeat',
    patterns: ['packages/desktop/**'],
  },
  {
    id: 'mobile-relay',
    gate: 'pnpm typecheck:mobile 与 apps/relay 集成测试；同步核对远程连接、配对与协议信封兼容',
    patterns: ['apps/mobile/**', 'apps/relay/**'],
  },
  {
    id: 'security-observability',
    gate: 'pnpm check-secrets、pnpm check-observability；新增/修改内置工具、宿主子系统或 MCP 能力时同步登记 LOG_DOMAINS / HOST_SUBSYSTEM_LOG_MANIFEST 与审计事件',
    patterns: [
      'packages/core/src/capabilities/security/**',
      'packages/core/src/capabilities/shell/**',
      'packages/core/src/capabilities/net/**',
      'packages/core/src/capabilities/tools/**',
      'packages/mcp/**',
    ],
  },
];

/** 将简化的 glob 路径模式（支持 `**` 与 `*`）编译为 POSIX 相对路径正则。 */
function compileGlob(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replaceAll('\u0000', '(?:.+/)?')
    .replaceAll('\u0001', '.*');
  return new RegExp(`^${escaped}$`);
}

/** 将任意输入路径归一化为仓库根目录下的 POSIX 相对路径，消除平台分隔符差异。 */
function normalizeRepoPath(inputPath: string, root: string): string {
  const rel = path.isAbsolute(inputPath) ? path.relative(root, inputPath) : inputPath;
  return rel.replaceAll('\\', '/').replace(/^\.\//, '');
}

/**
 * 列出仓库内受管及未忽略的新增文件；优先使用 `git ls-files`，在无 Git 环境的临时目录测试中回退到目录遍历。
 * 纳入未跟踪的非忽略文件，避免新文件尚未 `git add` 时误报悬空模式。
 */
function listTrackedFiles(root: string): string[] {
  try {
    const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    const results: string[] = [];
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist') {
          continue;
        }
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
        } else if (entry.isFile()) {
          results.push(normalizeRepoPath(abs, root));
        }
      }
    };
    walk(root);
    return results;
  }
}

/**
 * 收集当前工作区及未合入上游分支的改动文件列表。
 * 失败时降级为空数组并由调用方决定是否显式传参，不抛出未捕获异常阻塞开发流程。
 */
export function collectChangedFiles(root: string = repositoryRoot): string[] {
  const files = new Set<string>();
  const runGit = (args: string[]): string[] => {
    try {
      const out = execFileSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    } catch {
      return [];
    }
  };

  for (const base of ['@{upstream}', 'origin/main', 'main']) {
    const mergeBase = runGit(['merge-base', 'HEAD', base])[0];
    if (mergeBase) {
      for (const f of runGit(['diff', '--name-only', `${mergeBase}...HEAD`])) {
        files.add(f);
      }
      break;
    }
  }
  for (const f of runGit(['diff', '--name-only'])) files.add(f);
  for (const f of runGit(['diff', '--cached', '--name-only'])) files.add(f);
  for (const f of runGit(['ls-files', '--others', '--exclude-standard'])) files.add(f);

  return [...files].map((f) => normalizeRepoPath(f, root)).sort();
}

/**
 * 根据改动路径计算命中的风险分级列表（按 `RISK_TIERS` 优先级排序）。
 * 仅命中默认范围（如纯文档或普通模块）时返回空数组，调用方只需执行基础 `pnpm verify`。
 */
export function evaluateRiskTiers(
  paths: readonly string[],
  root: string = repositoryRoot,
  tiers: readonly RiskTierDefinition[] = RISK_TIERS,
): RiskTierMatch[] {
  const normalized = [...new Set(paths.map((p) => normalizeRepoPath(p, root)).filter(Boolean))];
  const matches: RiskTierMatch[] = [];
  for (const tier of tiers) {
    const regexes = tier.patterns.map(compileGlob);
    const matchedFiles = normalized.filter((file) => regexes.some((re) => re.test(file)));
    if (matchedFiles.length > 0) {
      matches.push({ id: tier.id, gate: tier.gate, matchedFiles });
    }
  }
  return matches;
}

/**
 * 自检所有风险分级路径模式是否至少命中一个仓库内受管文件。
 * 防止文件重命名或目录重构后，某个高危路径悄然掉回默认检查级别。
 */
export function selfCheckRiskTiers(
  root: string = repositoryRoot,
  tiers: readonly RiskTierDefinition[] = RISK_TIERS,
): string[] {
  const tracked = listTrackedFiles(root);
  const deadPatterns: string[] = [];
  for (const tier of tiers) {
    for (const pattern of tier.patterns) {
      const re = compileGlob(pattern);
      if (!tracked.some((file) => re.test(file))) {
        deadPatterns.push(`[${tier.id}] 未命中任何受管文件：${pattern}`);
      }
    }
  }
  return deadPatterns;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  const args = process.argv.slice(2);
  if (args.includes('--self-check')) {
    const errors = selfCheckRiskTiers();
    if (errors.length > 0) {
      for (const err of errors) {
        console.error(`✖ [risk-tier] ${err}`);
      }
      process.exit(1);
    }
    console.log('✔ [risk-tier] 所有风险分级路径模式均有效命中受管文件。');
    process.exit(0);
  }

  const targetPaths = args.length > 0 ? args : collectChangedFiles();
  const matches = evaluateRiskTiers(targetPaths);
  if (matches.length === 0) {
    console.log('✔ [risk-tier] 仅命中默认风险级别，执行基础 `pnpm verify` 即可。');
    process.exit(0);
  }

  console.log('! [risk-tier] 命中高风险路径，请在 `pnpm verify` 之外补充以下门禁：');
  for (const match of matches) {
    const sample = match.matchedFiles.slice(0, 3).join(', ');
    const more = match.matchedFiles.length > 3 ? ` 等 ${match.matchedFiles.length} 个文件` : '';
    console.log(`  - [${match.id}] ${match.gate}`);
    console.log(`    触发路径: ${sample}${more}`);
  }
}
