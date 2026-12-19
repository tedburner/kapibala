import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const clientSrcDir = path.join(repositoryRoot, 'packages/client/src');
const protocolSrcDir = path.join(repositoryRoot, 'packages/protocol/src');

function isForbiddenModule(spec: string): boolean {
  return spec === 'electron' || spec.startsWith('node:') || isBuiltin(spec);
}

function collectTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && /\.[cm]?tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results;
}

/**
 * 校验 `@kiturone/kapibala-client` 源码严禁依赖 Node 内置模块、`Buffer`、`process` 或 `electron`，
 * 保证同一份产物可在 Electron 渲染层与 React Native / Hermes 中安全运行。
 */
export function checkClientBoundary(
  srcDirs: string | readonly string[] = [clientSrcDir, protocolSrcDir],
): string[] {
  const dirs = typeof srcDirs === 'string' ? [srcDirs] : srcDirs;
  const violations: string[] = [];
  for (const srcDir of dirs) {
    for (const file of collectTsFiles(srcDir)) {
      const source = fs.readFileSync(file, 'utf8');
      const rel = path.relative(repositoryRoot, file).replaceAll('\\', '/');
      const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);

      const visit = (node: ts.Node): void => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          const spec = node.moduleSpecifier.text;
          if (isForbiddenModule(spec)) {
            violations.push(`${rel}: forbidden platform module import "${spec}"`);
          }
        }
        // 拦截动态 import('node:...') 与 require('...') 绕过静态 import 检查。
        if (ts.isCallExpression(node) && node.arguments.length > 0) {
          const firstArg = node.arguments[0];
          const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
          const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
          if ((isDynamicImport || isRequire) && firstArg && ts.isStringLiteral(firstArg)) {
            const spec = firstArg.text;
            if (isForbiddenModule(spec)) {
              violations.push(`${rel}: forbidden dynamic platform module load "${spec}"`);
            }
          }
        }
        if (ts.isIdentifier(node) && (node.text === 'Buffer' || node.text === 'process')) {
          const parent = node.parent;
          const isGlobalHostAccess =
            ts.isPropertyAccessExpression(parent) &&
            parent.name === node &&
            ts.isIdentifier(parent.expression) &&
            (parent.expression.text === 'globalThis' ||
              parent.expression.text === 'global' ||
              parent.expression.text === 'window' ||
              parent.expression.text === 'self');
          const isPropertyName =
            !isGlobalHostAccess &&
            ((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
              (ts.isPropertyAssignment(parent) && parent.name === node) ||
              (ts.isPropertySignature(parent) && parent.name === node));
          if (!isPropertyName) {
            violations.push(`${rel}: forbidden Node global "${node.text}"`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
  }
  return violations;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const violations = checkClientBoundary();
  if (violations.length > 0) {
    console.error('[check-client-boundary] 发现跨端边界违规：');
    for (const v of violations) console.error(`  - ${v}`);
    process.exit(1);
  }
  console.log('[check-client-boundary] OK');
}
