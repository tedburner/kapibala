import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { PROVIDER_METAS } from '../packages/host/src/host/providers.js';
import {
  BUILTIN_PROFILES,
  DEFAULT_MODEL_ID,
  LEGACY_PROFILE_REDIRECT,
  detectProviderFamily,
} from '../packages/host/src/host/settings.js';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));

/** 仓库级结构不变量违规项；由 AST 或确定性文件扫描产出，替代无法机械拦截的散文约束。 */
export interface RepoInvariantViolation {
  readonly file: string;
  readonly line?: number;
  readonly rule:
    | 'realpath-native'
    | 'cmd-ascii'
    | 'brand-spelling'
    | 'host-internal-no-star-export'
    | 'cli-compat-barrel-only'
    | 'no-root-claude-md'
    | 'no-agent-files-in-publish'
    | 'dev-verify-parity'
    | 'builtin-catalog-integrity'
    | 'scripts-toolchain-env'
    | 'no-loadSettings-with-saveGlobalSettings';
  readonly message: string;
}

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']);
const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.kapibala',
  '.turbo',
  '.tsup',
  '.workbuddy',
  'coverage',
  'release',
]);

const CLI_COMPAT_BARRELS = [
  'packages/cli/src/protocol/index.ts',
  'packages/cli/src/view-model/index.ts',
  'packages/cli/src/client/index.ts',
  'packages/cli/src/host/index.ts',
] as const;

const CORE_TOOLCHAIN_SCRIPTS = [
  'scripts/build.mjs',
  'scripts/dev-desktop.mjs',
  'scripts/dev.mjs',
  'scripts/flow.ts',
  'scripts/release.ts',
  'scripts/desktop-package.ts',
] as const;

const PUBLIC_PACKAGE_MANIFESTS = [
  'packages/core/package.json',
  'packages/mcp/package.json',
  'packages/cli/package.json',
] as const;

const LEGACY_TYPO_PATTERN = new RegExp(`kap${'bala'}`, 'i');

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function relPath(root: string, abs: string): string {
  return path.relative(root, abs).replaceAll('\\', '/');
}

function lineOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

/**
 * 检查单个 TypeScript/JavaScript 源码中的 AST 级不变量：
 * - `packages/*\/src` 禁止裸调用 `realpathSync(...)`（Windows 8.3 短路径与项目信任身份失配）；
 * - 禁止在核心构建/发布脚本里展开 `...process.env`（绕过 `toolchainEnv()` 清洗宿主钩子）；
 * - 禁止将 `loadSettings(...)` 返回值直接传给 `saveGlobalSettings(...)`（会物化未启用的内置模型）。
 */
export function checkSourceAstInvariants(
  file: string,
  source: string,
  options: {
    readonly checkRealpathNative?: boolean;
    readonly checkToolchainEnvSpread?: boolean;
    readonly checkLoadSettingsWrite?: boolean;
  },
): RepoInvariantViolation[] {
  const violations: RepoInvariantViolation[] = [];
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const loadSettingsVars = new Set<string>();

  const visit = (node: ts.Node): void => {
    if (options.checkRealpathNative && ts.isCallExpression(node)) {
      const expr = node.expression;
      const isBareRealpath =
        (ts.isIdentifier(expr) && expr.text === 'realpathSync') ||
        (ts.isPropertyAccessExpression(expr) && expr.name.text === 'realpathSync');
      if (isBareRealpath) {
        violations.push({
          file,
          line: lineOf(sf, node),
          rule: 'realpath-native',
          message:
            '必须使用 fs.realpathSync.native(...) 替代 realpathSync(...)，防止 Windows 8.3 短名失配',
        });
      }
    }

    if (options.checkToolchainEnvSpread && ts.isSpreadAssignment(node)) {
      const expr = node.expression;
      if (
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === 'process' &&
        expr.name.text === 'env'
      ) {
        violations.push({
          file,
          line: lineOf(sf, node),
          rule: 'scripts-toolchain-env',
          message:
            '禁止展开 ...process.env，必须经 toolchainEnv() 或 desktopLaunchEnv() 构造子进程环境',
        });
      }
    }

    if (options.checkLoadSettingsWrite) {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isCallExpression(node.initializer) &&
        ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === 'loadSettings'
      ) {
        loadSettingsVars.add(node.name.text);
      }
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'saveGlobalSettings' &&
        node.arguments.length > 0
      ) {
        const firstArg = node.arguments[0];
        const directCall =
          ts.isCallExpression(firstArg) &&
          ts.isIdentifier(firstArg.expression) &&
          firstArg.expression.text === 'loadSettings';
        const viaVar = ts.isIdentifier(firstArg) && loadSettingsVars.has(firstArg.text);
        if (directCall || viaVar) {
          violations.push({
            file,
            line: lineOf(sf, node),
            rule: 'no-loadSettings-with-saveGlobalSettings',
            message:
              '禁止将 loadSettings() 合并结果直接写回 saveGlobalSettings()，请改用 loadGlobalSettingsForWrite()',
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

/**
 * 校验 `packages/host/src/host/internal.ts` 仅使用显式命名导出，禁止 `export *`。
 * 多模块星号重导出在 ESM 下遇到同名符号会静默丢弃，必须在门禁阶段拦截。
 */
export function checkHostInternalNoStarExport(
  file: string,
  source: string,
): RepoInvariantViolation[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const violations: RepoInvariantViolation[] = [];
  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt) && !stmt.exportClause) {
      violations.push({
        file,
        line: lineOf(sf, stmt),
        rule: 'host-internal-no-star-export',
        message: 'packages/host/src/host/internal.ts 禁止使用 export *，请使用显式命名导出清单',
      });
    }
  }
  return violations;
}

/**
 * 校验 CLI 兼容转发 barrel 仅包含指向 `@kiturone/kapibala-host/*` 的重导出语句，
 * 防止业务逻辑回流到面向 npm 消费者的转发入口。
 */
export function checkCliCompatBarrelOnly(file: string, source: string): RepoInvariantViolation[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const violations: RepoInvariantViolation[] = [];
  for (const stmt of sf.statements) {
    const isHostReexport =
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text.startsWith('@kiturone/kapibala-host/');
    if (!isHostReexport) {
      violations.push({
        file,
        line: lineOf(sf, stmt),
        rule: 'cli-compat-barrel-only',
        message: 'CLI 兼容转发 barrel 仅允许从 @kiturone/kapibala-host/* 重导出，严禁写入业务逻辑',
      });
    }
  }
  return violations;
}

/**
 * 校验 `.cmd` 文件严格保持纯 ASCII（字节 `<= 0x7f`），防止 Windows cmd.exe
 * 在 `chcp` 生效前按 OEM/GBK 解析非 ASCII 字节导致语法损坏。
 */
export function checkCmdAscii(file: string, content: Buffer): RepoInvariantViolation[] {
  for (let i = 0; i < content.length; i++) {
    if (content[i]! > 0x7f) {
      return [
        {
          file,
          rule: 'cmd-ascii',
          message: `检测到非 ASCII 字节 0x${content[i]!.toString(16)}（偏移 ${i}）；.cmd 文件必须保持纯 ASCII`,
        },
      ];
    }
  }
  return [];
}

/**
 * 校验内置模型目录与厂商元数据一致性：
 * - `DEFAULT_MODEL_ID` 必须存在于 `BUILTIN_PROFILES`；
 * - `LEGACY_PROFILE_REDIRECT` 的每条重定向最终都能无环解析到有效内置模型；
 * - `BUILTIN_PROFILES` 中每个内置厂商族都在 `PROVIDER_METAS` 中有对应展示项。
 */
export function checkBuiltinCatalogIntegrity(): RepoInvariantViolation[] {
  const violations: RepoInvariantViolation[] = [];
  const file = 'packages/host/src/host/settings.ts';
  const builtinIds = new Set(BUILTIN_PROFILES.map((p) => p.id));

  if (!builtinIds.has(DEFAULT_MODEL_ID)) {
    violations.push({
      file,
      rule: 'builtin-catalog-integrity',
      message: `DEFAULT_MODEL_ID (${DEFAULT_MODEL_ID}) 不存在于 BUILTIN_PROFILES`,
    });
  }

  for (const [legacyId, directTarget] of Object.entries(LEGACY_PROFILE_REDIRECT)) {
    const visited = new Set<string>([legacyId]);
    let current: string | undefined = directTarget;
    let cycle = false;
    while (current && LEGACY_PROFILE_REDIRECT[current]) {
      if (visited.has(current)) {
        cycle = true;
        break;
      }
      visited.add(current);
      current = LEGACY_PROFILE_REDIRECT[current];
    }
    if (cycle) {
      violations.push({
        file,
        rule: 'builtin-catalog-integrity',
        message: `LEGACY_PROFILE_REDIRECT 存在循环重定向：${legacyId}`,
      });
    } else if (!current || !builtinIds.has(current)) {
      violations.push({
        file,
        rule: 'builtin-catalog-integrity',
        message: `LEGACY_PROFILE_REDIRECT["${legacyId}"] 指向不存在的内置模型 "${current ?? ''}"`,
      });
    }
  }

  const providerKeys = new Set(PROVIDER_METAS.map((m) => m.key));
  for (const profile of BUILTIN_PROFILES) {
    const family = detectProviderFamily(profile);
    if (!providerKeys.has(family)) {
      violations.push({
        file: 'packages/host/src/host/providers.ts',
        rule: 'builtin-catalog-integrity',
        message: `内置模型 "${profile.id}" 的厂商族 "${family}" 缺失 PROVIDER_METAS 条目`,
      });
    }
  }

  return violations;
}

/** 运行全仓结构不变量检查并返回违规列表；供门禁 CLI 与集成测试共用。 */
export function checkRepoInvariants(root = repositoryRoot): RepoInvariantViolation[] {
  const violations: RepoInvariantViolation[] = [];

  // 1. 根目录禁止存在 CLAUDE.md（会导致 Claude Code 关闭 AGENTS.md 与嵌套链路）
  if (fs.existsSync(path.join(root, 'CLAUDE.md'))) {
    violations.push({
      file: 'CLAUDE.md',
      rule: 'no-root-claude-md',
      message: '根目录禁止存在 CLAUDE.md，避免屏蔽 AGENTS.md 与嵌套 AGENTS.md 链路',
    });
  }

  // 2. 公共发布包白名单不得漏入 AGENTS.md 或 .agents
  for (const manifestRel of PUBLIC_PACKAGE_MANIFESTS) {
    const manifestAbs = path.join(root, manifestRel);
    if (!fs.existsSync(manifestAbs)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf8')) as { files?: string[] };
    for (const entry of manifest.files ?? []) {
      if (entry.includes('AGENTS.md') || entry.includes('.agents')) {
        violations.push({
          file: manifestRel,
          rule: 'no-agent-files-in-publish',
          message: `发布白名单 files 不得包含 Agent 说明文件或钩子目录：${entry}`,
        });
      }
    }
  }

  // 3. scripts/dev.mjs --verify-only 必须与 pnpm verify 同源（typecheck + test + lint + check-secrets）
  const devScriptAbs = path.join(root, 'scripts/dev.mjs');
  const rootPkgAbs = path.join(root, 'package.json');
  if (fs.existsSync(devScriptAbs) && fs.existsSync(rootPkgAbs)) {
    const devSource = fs.readFileSync(devScriptAbs, 'utf8');
    const verifyOnlyIdx = devSource.indexOf('if (opts.verifyOnly)');
    const verifyOnlySlice =
      verifyOnlyIdx >= 0 ? devSource.slice(verifyOnlyIdx, verifyOnlyIdx + 600) : '';
    const delegatesToVerify = /run\(\s*['"]pnpm['"]\s*,\s*\[\s*['"]verify['"]\s*\]\s*\)/.test(
      verifyOnlySlice,
    );
    const rootPkg = JSON.parse(fs.readFileSync(rootPkgAbs, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const verifyCmd = rootPkg.scripts?.verify ?? '';
    const lintCmd = rootPkg.scripts?.lint ?? '';
    const hasParity =
      delegatesToVerify &&
      verifyCmd.includes('pnpm typecheck') &&
      verifyCmd.includes('pnpm test') &&
      verifyCmd.includes('pnpm lint') &&
      lintCmd.includes('pnpm check-secrets');
    if (!hasParity) {
      violations.push({
        file: 'scripts/dev.mjs',
        rule: 'dev-verify-parity',
        message:
          '--verify-only 必须委托 pnpm verify（且包含 typecheck、test、lint 与 check-secrets）',
      });
    }
  }

  // 4. packages/host/src/host/internal.ts 禁止 export *
  const hostInternalRel = 'packages/host/src/host/internal.ts';
  const hostInternalAbs = path.join(root, hostInternalRel);
  if (fs.existsSync(hostInternalAbs)) {
    violations.push(
      ...checkHostInternalNoStarExport(hostInternalRel, fs.readFileSync(hostInternalAbs, 'utf8')),
    );
  }

  // 5. CLI 兼容转发 barrel 严禁包含业务逻辑
  for (const barrelRel of CLI_COMPAT_BARRELS) {
    const barrelAbs = path.join(root, barrelRel);
    if (fs.existsSync(barrelAbs)) {
      violations.push(...checkCliCompatBarrelOnly(barrelRel, fs.readFileSync(barrelAbs, 'utf8')));
    }
  }

  // 6. 核心构建/发布脚本禁止 ...process.env
  for (const scriptRel of CORE_TOOLCHAIN_SCRIPTS) {
    const scriptAbs = path.join(root, scriptRel);
    if (fs.existsSync(scriptAbs)) {
      violations.push(
        ...checkSourceAstInvariants(scriptRel, fs.readFileSync(scriptAbs, 'utf8'), {
          checkToolchainEnvSpread: true,
        }),
      );
    }
  }

  // 7. 扫描 packages/*/src：realpathSync.native、loadSettings 写回拦截、品牌拼写
  const packagesDir = path.join(root, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const pkg of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      const srcDir = path.join(packagesDir, pkg.name, 'src');
      for (const abs of walkFiles(srcDir)) {
        const ext = path.extname(abs);
        if (!SOURCE_EXTENSIONS.has(ext)) continue;
        const rel = relPath(root, abs);
        const source = fs.readFileSync(abs, 'utf8');
        violations.push(
          ...checkSourceAstInvariants(rel, source, {
            checkRealpathNative: true,
            checkLoadSettingsWrite:
              pkg.name === 'cli' || pkg.name === 'host' || pkg.name === 'desktop',
          }),
        );
        if (LEGACY_TYPO_PATTERN.test(source)) {
          violations.push({
            file: rel,
            rule: 'brand-spelling',
            message: '检测到旧品牌错拼，品牌名必须统一为 Kapibala',
          });
        }
      }
    }
  }

  // 8. 全仓 .cmd 必须纯 ASCII
  for (const abs of walkFiles(path.join(root, 'scripts'))) {
    if (abs.endsWith('.cmd')) {
      violations.push(...checkCmdAscii(relPath(root, abs), fs.readFileSync(abs)));
    }
  }

  // 9. 内置模型目录与厂商元数据一致性
  violations.push(...checkBuiltinCatalogIntegrity());

  return violations;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  const violations = checkRepoInvariants();
  if (violations.length > 0) {
    for (const v of violations) {
      const loc = v.line ? `${v.file}:${v.line}` : v.file;
      console.error(`✖ [${v.rule}] ${loc} — ${v.message}`);
    }
    process.exit(1);
  }
  console.log(
    '✔ [Invariants] 仓库结构不变量校验通过（realpath.native / ASCII .cmd / 品牌拼写 / 导出边界 / 目录一致性）。',
  );
}
