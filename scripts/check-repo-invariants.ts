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
    | 'no-loadSettings-with-saveGlobalSettings'
    | 'max-source-file-lines';
  readonly message: string;
}

/** 生产源码单文件默认硬上限（不含纯文案词典与桌面渲染层更严的 450 行独立门禁）。 */
export const MAX_SOURCE_FILE_LINES = 600;

/**
 * 存量超 600 行源码白名单棘轮：记录既有物理行数上限，只准减不准增。
 * 随模块拆解持续收敛，严禁为新功能调大存量上限或新增条目。
 */
export const LEGACY_FILE_LINE_CAPS: Readonly<Record<string, number>> = {
  'packages/cli/src/commands/catalog.ts': 647,
  'packages/cli/src/commands/external.ts': 992,
  'packages/cli/src/commands/mcp.ts': 772,
  'packages/cli/src/index.ts': 793,
  'packages/cli/src/input-coordinator.ts': 611,
  'packages/cli/src/local-host/registry.ts': 673,
  'packages/cli/src/local-host/server.ts': 2284,
  'packages/core/src/capabilities/net/ip-security.ts': 611,
  'packages/core/src/capabilities/security/rules.ts': 1039,
  'packages/core/src/capabilities/shell/command-class.ts': 1882,
  'packages/core/src/capabilities/shell/script-trust.ts': 1215,
  'packages/core/src/capabilities/tools/builtin/fs.ts': 743,
  'packages/core/src/capabilities/tools/builtin/web-fetch.ts': 660,
  'packages/core/src/context/catalog.ts': 892,
  'packages/core/src/context/manager.ts': 1399,
  'packages/core/src/context/reference.ts': 809,
  'packages/core/src/context/session-manager.ts': 1379,
  'packages/core/src/context/session-store.ts': 1320,
  'packages/core/src/context/session/index.ts': 2987,
  'packages/core/src/models/anthropic/index.ts': 661,
  'packages/core/src/models/openai-compatible/index.ts': 648,
  'packages/core/src/models/openai-responses/index.ts': 801,
  'packages/core/src/runtime/agent/runtime.ts': 1621,
  'packages/core/src/runtime/executor/index.ts': 849,
  'packages/core/src/runtime/loop/index.ts': 1038,
  'packages/core/src/types/index.ts': 711,
  'packages/desktop/src/agent-host/desktop-host.ts': 3610,
  'packages/desktop/src/agent-host/resource-service.ts': 864,
  'packages/desktop/src/agent-host/terminal-service.ts': 1142,
  'packages/desktop/src/main/index.ts': 1112,
  'packages/desktop/src/main/main-logger.ts': 615,
  'packages/desktop/src/shared/contracts.ts': 3447,
  'packages/host/src/client/local-client.ts': 662,
  'packages/host/src/host/checkpoint/diff-restore.ts': 877,
  'packages/host/src/host/checkpoint/repo.ts': 644,
  'packages/host/src/host/checkpoint/service.ts': 840,
  'packages/host/src/host/context/inspector.ts': 1125,
  'packages/host/src/host/external/config.ts': 768,
  'packages/host/src/host/external/drivers/acp/acp-driver.ts': 1399,
  'packages/host/src/host/external/drivers/acp/projector.ts': 639,
  'packages/host/src/host/external/drivers/acp/tolerance.ts': 927,
  'packages/host/src/host/external/drivers/claude-cli.ts': 1701,
  'packages/host/src/host/external/drivers/codex-app-server.ts': 1670,
  'packages/host/src/host/external/drivers/pi-rpc.ts': 1786,
  'packages/host/src/host/external/process.ts': 1085,
  'packages/host/src/host/external/registry.ts': 606,
  'packages/host/src/host/external/service.ts': 2851,
  'packages/host/src/host/managed-session.ts': 2010,
  'packages/host/src/host/resource/agent-import.ts': 622,
  'packages/host/src/host/resource/mcp-import.ts': 870,
  'packages/host/src/host/resource/skill-import.ts': 1071,
  'packages/host/src/host/resource/skill-remote-install.ts': 637,
  'packages/host/src/host/settings.ts': 1455,
  'packages/host/src/host/subagent-runner.ts': 681,
  'packages/host/src/host/watch/service.ts': 1027,
  'packages/host/src/host/worktree/service.ts': 2069,
  'packages/host/src/protocol/results.ts': 1487,
  'packages/host/src/protocol/types.ts': 1264,
  'packages/mcp/src/client.ts': 654,
  'packages/mcp/src/manager.ts': 1209,
};

/** 校验单文件物理行数不超过默认上限或存量棘轮上限（纯 i18n 文案词典文件不计入逻辑源码限制）。 */
export function checkMaxSourceFileLines(
  file: string,
  source: string,
  caps: Readonly<Record<string, number>> = LEGACY_FILE_LINE_CAPS,
): RepoInvariantViolation[] {
  if (file.startsWith('packages/desktop/src/shared/i18n/')) return [];
  if (!file.endsWith('.ts') && !file.endsWith('.tsx')) return [];
  const lineCount = source.split('\n').length;
  const limit = caps[file] ?? MAX_SOURCE_FILE_LINES;
  if (lineCount > limit) {
    return [
      {
        file,
        line: lineCount,
        rule: 'max-source-file-lines',
        message: `源码行数 ${lineCount} 超过上限 ${limit}（新文件上限 ${MAX_SOURCE_FILE_LINES}，存量白名单只准减不准增）`,
      },
    ];
  }
  return [];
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
        violations.push(...checkMaxSourceFileLines(rel, source));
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
