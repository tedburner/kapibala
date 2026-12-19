// 在仓库根目录执行 node scripts/measure-production.mjs，基线默认为当前提交。
// 统计手写运行时代码非空行，保留源文件中的注释、类型声明与样式。新增未跟踪文件同样计入。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
const list = (...args) =>
  git(...args)
    .split('\0')
    .filter(Boolean);
const base = git(
  'rev-parse',
  '--verify',
  '--end-of-options',
  `${process.argv[2] ?? 'HEAD'}^{commit}`,
).trim();
const tracked = new Set(list('ls-tree', '-r', '--name-only', '-z', base));
const changed = new Set(list('diff', '--name-only', '--no-renames', '-z', base));
const working = list('ls-files', '--cached', '--others', '--exclude-standard', '-z');
const count = (body) => body.split('\n').filter((line) => line.trim()).length;
const modules = {};
let before = 0;
let after = 0;
for (const file of new Set([...tracked, ...working])) {
  if (
    file !== 'apps/mobile/index.js' &&
    !/^(?:packages|apps)\/[^/]+\/(?:src|modules|plugins)\/.+\.(?:tsx?|[cm]?jsx?|css|swift|kt|html|vue|rs)$/.test(
      file,
    )
  )
    continue;
  if (/\.(?:test|spec)\.|generated|\/(?:tests|__tests__|fixtures)\//.test(file)) continue;
  const current = existsSync(file) ? count(readFileSync(file, 'utf8')) : 0;
  const original = !tracked.has(file)
    ? 0
    : changed.has(file)
      ? count(git('show', `${base}:${file}`))
      : current;
  const name = file.split('/').slice(0, 2).join('/');
  modules[name] ??= { before: 0, after: 0 };
  const stats = modules[name];
  stats.before += original;
  stats.after += current;
  before += original;
  after += current;
}
console.table(modules);
console.log({ base, before, after, removed: before - after, target: Math.floor(before / 2) });
