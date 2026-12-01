import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { LOG_DOMAINS } from '../packages/core/src/extensibility/logging/index.js';
import {
  HOST_SUBSYSTEM_LOG_MANIFEST,
  type HostSubsystemLogEntry,
} from '../packages/host/src/host/observability.js';
import { BUILTIN_TOOL_DISPLAY } from '../packages/host/src/host/ui/tool-presentation.js';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));

/** `checkObservability` 静态门禁可注入校验目标（默认扫描当前仓库真实目录与注册表）。 */
export interface CheckObservabilityOptions {
  readonly hostSrcDir?: string;
  readonly coreSrcDir?: string;
  readonly extraSubsystemPaths?: Readonly<Record<string, readonly string[]>>;
  readonly manifest?: Readonly<Record<string, HostSubsystemLogEntry>>;
  readonly builtinToolNames?: readonly string[];
  readonly displayToolNames?: readonly string[];
  readonly validDomains?: readonly string[];
}

function collectTsFiles(targetPath: string): string[] {
  if (!fs.existsSync(targetPath)) return [];
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    return /\.[cm]?tsx?$/.test(targetPath) && !targetPath.endsWith('.d.ts') ? [targetPath] : [];
  }
  const results: string[] = [];
  for (const item of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const full = path.join(targetPath, item.name);
    if (item.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (item.isFile() && /\.[cm]?tsx?$/.test(item.name) && !item.name.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results;
}

/**
 * 通过 TypeScript AST 静态提取源码目录内所有 `defineTool({ name: '...' })` 声明的内置工具字面量名称，
 * 确保未来在 Core 或 Host 新增任何工具时，无需人工维护第三份名单即可被门禁自动捕获。
 */
export function discoverDefinedToolNames(directories: readonly string[]): string[] {
  const names = new Set<string>();
  for (const dir of directories) {
    for (const file of collectTsFiles(dir)) {
      const source = fs.readFileSync(file, 'utf8');
      if (!source.includes('defineTool')) continue;
      const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'defineTool' &&
          node.arguments[0] &&
          ts.isObjectLiteralExpression(node.arguments[0])
        ) {
          for (const prop of node.arguments[0].properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              ts.isIdentifier(prop.name) &&
              prop.name.text === 'name' &&
              ts.isStringLiteralLike(prop.initializer)
            ) {
              names.add(prop.initializer.text);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
  }
  return [...names].sort();
}

const IMPURE_IO_PATTERN =
  /\b(?:node:child_process|child_process|writeFileSync|appendFileSync|writeFile|appendFile|rmSync|unlinkSync)\b/;

const LOGGER_CALL_METHODS = new Set(['record', 'recordAudit', 'forDomain']);
const LOGGER_RECEIVER_HINT_RE = /(?:log|logger|audit|observability|hub)/i;

function isLikelyLoggerReceiver(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) {
    return LOGGER_RECEIVER_HINT_RE.test(expr.text);
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return LOGGER_RECEIVER_HINT_RE.test(expr.name.text) || isLikelyLoggerReceiver(expr.expression);
  }
  if (ts.isCallExpression(expr)) {
    return isLikelyLoggerReceiver(expr.expression);
  }
  if (ts.isNonNullExpression(expr) || ts.isParenthesizedExpression(expr)) {
    return isLikelyLoggerReceiver(expr.expression);
  }
  return false;
}

/**
 * 基于 TypeScript AST 检查源码文件是否包含真实的日志调用（`.record(...)` / `.recordAudit(...)` / `.forDomain(...)`），
 * 要求接收者语义归属日志/审计/可观测对象，排除注释、未使用接口字段与无关对象（如 `metrics.record()`）绕过门禁。
 */
function analyzeLoggerAst(files: readonly string[]): {
  readonly hasRealLoggerCall: boolean;
  readonly stringLiterals: ReadonlySet<string>;
} {
  let hasRealLoggerCall = false;
  const stringLiterals = new Set<string>();

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        if (
          ts.isPropertyAccessExpression(expr) &&
          LOGGER_CALL_METHODS.has(expr.name.text) &&
          isLikelyLoggerReceiver(expr.expression)
        ) {
          hasRealLoggerCall = true;
        }
      } else if (ts.isStringLiteralLike(node)) {
        stringLiterals.add(node.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }

  return { hasRealLoggerCall, stringLiterals };
}

/**
 * 静态校验宿主一级子系统目录、跨包非目录子系统（`mcp` / `terminal`）与全量内置工具的可观测性登记与真实 AST 接线（019 §8.4）：
 * 1. `packages/host/src/host/*` 下每个一级子目录必须在 `HOST_SUBSYSTEM_LOG_MANIFEST` 登记有效 `LogDomain`；
 * 2. 非纯函数子系统（`pure !== true`）实现文件中必须存在真实 AST `.record(...)` / `.recordAudit(...)` / `.forDomain(...)` 调用（注释与空字段不通过）；
 * 3. 非目录宿主子系统（如 `mcp`、`terminal`）同样受 AST 日志调用扫描；
 * 4. 标记 `pure: true` 的无状态辅助目录必须提供非空 `pureJustification`，且严禁引入子进程或磁盘写操作；
 * 5. 子系统声明的 `auditEvents` 必须出现在真实源码字符串字面量中（排除 `observability.ts` 自身清单）；
 * 6. 所有源码 `defineTool(...)` 工具与 `BUILTIN_TOOL_DISPLAY` 键集合必须在 `BUILTIN_TOOL_DISPLAY` 和 `HOST_SUBSYSTEM_LOG_MANIFEST` 双侧完备登记且声明 `auditEvents`。
 */
export function checkObservability(options: CheckObservabilityOptions = {}): void {
  const usingDefaultRepo = !options.hostSrcDir && !options.coreSrcDir;
  const hostSrcDir = options.hostSrcDir ?? path.join(repositoryRoot, 'packages/host/src/host');
  const coreSrcDir = options.coreSrcDir ?? path.join(repositoryRoot, 'packages/core/src');
  const extraSubsystemPaths: Readonly<Record<string, readonly string[]>> =
    options.extraSubsystemPaths ??
    (usingDefaultRepo
      ? {
          mcp: [
            path.join(repositoryRoot, 'packages/host/src/host/mcp.ts'),
            path.join(repositoryRoot, 'packages/mcp/src'),
          ],
          terminal: [
            path.join(repositoryRoot, 'packages/desktop/src/agent-host/terminal-service.ts'),
          ],
        }
      : {});
  const manifest = options.manifest ?? HOST_SUBSYSTEM_LOG_MANIFEST;
  const domainSet = new Set<string>(options.validDomains ?? LOG_DOMAINS);
  const displayNames = new Set<string>(
    options.displayToolNames ?? Object.keys(BUILTIN_TOOL_DISPLAY),
  );
  const discoveredTools =
    options.builtinToolNames ??
    [...new Set([...displayNames, ...discoverDefinedToolNames([coreSrcDir, hostSrcDir])])].sort();

  const violations: string[] = [];

  // 1. 校验注册表自身条目结构合法性
  for (const [key, entry] of Object.entries(manifest)) {
    if (!domainSet.has(entry.domain)) {
      violations.push(
        `Manifest entry "${key}" uses unknown LogDomain "${entry.domain}" (must be in LOG_DOMAINS).`,
      );
    }
    if (!entry.description || entry.description.trim().length < 4) {
      violations.push(`Manifest entry "${key}" must provide a meaningful description.`);
    }
  }

  // 2. 扫描宿主一级子模块目录
  if (fs.existsSync(hostSrcDir)) {
    const subdirs = fs
      .readdirSync(hostSrcDir, { withFileTypes: true })
      .filter((item) => item.isDirectory())
      .map((item) => item.name)
      .sort();

    for (const dirName of subdirs) {
      const entry = manifest[dirName];
      if (!entry || entry.kind !== 'subsystem') {
        violations.push(
          `Host subsystem directory "packages/host/src/host/${dirName}" is missing from HOST_SUBSYSTEM_LOG_MANIFEST (kind: 'subsystem').`,
        );
        continue;
      }

      const tsFiles = collectTsFiles(path.join(hostSrcDir, dirName));
      const combinedSource = tsFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n');

      if (entry.pure === true) {
        if (!entry.pureJustification || entry.pureJustification.trim().length < 8) {
          violations.push(
            `Host subsystem "${dirName}" is marked pure: true without a valid pureJustification.`,
          );
        }
        if (IMPURE_IO_PATTERN.test(combinedSource)) {
          violations.push(
            `Host subsystem "${dirName}" is marked pure: true in HOST_SUBSYSTEM_LOG_MANIFEST but contains child_process or disk mutation APIs.`,
          );
        }
      } else {
        const analysis = analyzeLoggerAst(tsFiles);
        if (!analysis.hasRealLoggerCall) {
          violations.push(
            `Host subsystem "${dirName}" (domain: ${entry.domain}) does not invoke EventLogger.record / recordAudit / forDomain in any implementation file.`,
          );
        }
      }
    }
  }

  // 3. 扫描跨包/单文件非目录子系统（如 mcp、terminal）
  for (const [subsystemKey, targetPaths] of Object.entries(extraSubsystemPaths)) {
    const entry = manifest[subsystemKey];
    if (!entry || entry.kind !== 'subsystem') {
      violations.push(
        `Extra subsystem "${subsystemKey}" is missing from HOST_SUBSYSTEM_LOG_MANIFEST (kind: 'subsystem').`,
      );
      continue;
    }
    if (entry.pure === true) continue;
    const files = targetPaths.flatMap((target) => collectTsFiles(target));
    const analysis = analyzeLoggerAst(files);
    if (!analysis.hasRealLoggerCall) {
      violations.push(
        `Extra subsystem "${subsystemKey}" (domain: ${entry.domain}) does not invoke EventLogger.record / recordAudit / forDomain.`,
      );
    }
  }

  // 4. 校验子系统与内置工具声明的 auditEvents 均在对应实现域的真实源码字符串字面量中落点
  if (usingDefaultRepo) {
    const observabilityManifestPath = path.resolve(
      repositoryRoot,
      'packages/host/src/host/observability.ts',
    );
    const managedSessionPath = path.join(hostSrcDir, 'managed-session.ts');
    const coreAuditLiterals = analyzeLoggerAst([
      ...collectTsFiles(coreSrcDir),
      ...collectTsFiles(hostSrcDir).filter(
        (file) => path.resolve(file) !== observabilityManifestPath,
      ),
    ]).stringLiterals;

    for (const [key, entry] of Object.entries(manifest)) {
      if (!entry.auditEvents?.length) continue;
      if (entry.kind === 'subsystem') {
        const subsystemDir = path.join(hostSrcDir, key);
        const scopedFiles: string[] = [];
        if (fs.existsSync(subsystemDir)) {
          scopedFiles.push(...collectTsFiles(subsystemDir));
        }
        if (extraSubsystemPaths[key]) {
          scopedFiles.push(
            ...extraSubsystemPaths[key]!.flatMap((target) => collectTsFiles(target)),
          );
        }
        if (key === 'mcp') {
          const mcpApprovalFile = path.join(hostSrcDir, 'resource/mcp-approval.ts');
          if (fs.existsSync(mcpApprovalFile)) scopedFiles.push(mcpApprovalFile);
        }
        if (key === 'resource') {
          if (fs.existsSync(managedSessionPath)) scopedFiles.push(managedSessionPath);
          const subagentApprovalPath = path.join(hostSrcDir, 'subagent-approval.ts');
          if (fs.existsSync(subagentApprovalPath)) scopedFiles.push(subagentApprovalPath);
        }
        const scopedLiterals = analyzeLoggerAst(
          scopedFiles.filter((file) => path.resolve(file) !== observabilityManifestPath),
        ).stringLiterals;
        for (const auditEvent of entry.auditEvents) {
          if (!scopedLiterals.has(auditEvent)) {
            violations.push(
              `Subsystem "${key}" declares auditEvent "${auditEvent}" in HOST_SUBSYSTEM_LOG_MANIFEST but its subsystem files do not emit that event.`,
            );
          }
        }
      } else if (entry.kind === 'tool') {
        for (const auditEvent of entry.auditEvents) {
          if (!coreAuditLiterals.has(auditEvent)) {
            violations.push(
              `Built-in tool "${key}" declares auditEvent "${auditEvent}" in HOST_SUBSYSTEM_LOG_MANIFEST but no core/host implementation emits that event.`,
            );
          }
        }
      }
    }
  }

  // 5. 校验全部内置工具在显示名表与可观测性清单中的同步覆盖
  for (const toolName of discoveredTools) {
    if (!displayNames.has(toolName)) {
      violations.push(
        `Built-in tool "${toolName}" is missing from BUILTIN_TOOL_DISPLAY (packages/host/src/host/ui/tool-presentation.ts).`,
      );
    }
    const entry = manifest[toolName];
    if (!entry || entry.kind !== 'tool') {
      violations.push(
        `Built-in tool "${toolName}" is missing from HOST_SUBSYSTEM_LOG_MANIFEST (kind: 'tool').`,
      );
      continue;
    }
    if (!entry.auditEvents || entry.auditEvents.length === 0) {
      violations.push(
        `Built-in tool "${toolName}" in HOST_SUBSYSTEM_LOG_MANIFEST must declare non-empty auditEvents.`,
      );
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Observability sync gate failed (${violations.length} violation(s)):\n${violations.map((v) => `  - ${v}`).join('\n')}`,
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkObservability();
  console.log(
    'Observability manifest, subsystem EventLogger wiring, and tool audit coverage passed.',
  );
}
