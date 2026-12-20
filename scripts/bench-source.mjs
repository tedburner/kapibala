// Node 24 配合 --import tsx 使用。只对审查涉及的模块切换实现，沿用同一份负载和本机依赖。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const base = '7f2e8b70526ab52f62b91f2e49a01a6028ed59f0';
const original = process.env.KPBL_BENCH_BASE === '1';
const sources = new Set([
  'packages/desktop/src/agent-host/remote/history.ts',
  'packages/desktop/src/agent-host/remote/snapshot.ts',
  'apps/mobile/src/timeline-merge.ts',
  'packages/host/src/host/checkpoint/diff-restore.ts',
  'packages/host/src/host/checkpoint/git-exec.ts',
  'packages/desktop/src/daemon/timeline/coalescer.ts',
  'packages/desktop/src/daemon/timeline/store.ts',
  'packages/desktop/src/daemon/timeline/sqlite-persistence.ts',
]);
registerHooks({
  load(url, context, next) {
    const path = url.startsWith('file:')
      ? relative(process.cwd(), fileURLToPath(url)).replaceAll('\\', '/')
      : '';
    if (!sources.has(path)) return next(url, context);
    const body = original
      ? execFileSync('git', ['show', `${base}:${path}`], { encoding: 'utf8' })
      : readFileSync(path, 'utf8');
    console.error(original ? base.slice(0, 7) : 'workspace', path);
    const source = ts.transpileModule(body, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    return { format: 'module', source, shortCircuit: true };
  },
});
