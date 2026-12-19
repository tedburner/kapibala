// 在仓库根目录执行 node --import tsx scripts/bench-checkpoint.mjs <旧提交> <新提交>。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { computeGroupedStructuredDiff } from '../packages/host/src/host/checkpoint/diff-restore.ts';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const [from = 'refs/tags/v0.1.12', to = 'HEAD', split] = process.argv.slice(2);
const sideGitDir = git('rev-parse', '--absolute-git-dir');
const startTree = git('rev-parse', '--verify', '--end-of-options', `${from}^{tree}`);
const endTree = git('rev-parse', '--verify', '--end-of-options', `${to}^{tree}`);
// 多轮会话按第一次修改该路径的树归组，复用生产服务的归因规则。
const groups = [{ startTree }];
if (split) {
  const middle = git('rev-parse', '--verify', '--end-of-options', `${split}^{tree}`);
  const paths = (a, b) =>
    new Set(
      execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', a, b], { encoding: 'utf8' })
        .split('\0')
        .filter(Boolean),
    );
  const early = paths(startTree, middle);
  const late = paths(middle, endTree);
  for (const p of early) late.delete(p);
  groups[0].paths = early;
  groups.push({ startTree: middle, paths: late });
  console.log({ middle, early: early.size, late: late.size });
}
const samples = [];
let digest;
for (let i = 0; i < 3; i++) {
  const start = performance.now();
  const result = await computeGroupedStructuredDiff({
    sideGitDir,
    groups,
    endTree,
  });
  samples.push(Number((performance.now() - start).toFixed(3)));
  const hash = createHash('sha256').update(JSON.stringify(result)).digest('hex');
  if (i === 0) {
    digest = hash;
    console.log({
      startTree,
      endTree,
      files: result.files.length,
      truncated: result.truncated,
      digest,
    });
  } else assert.equal(hash, digest);
}
console.log({ samples, medianMs: [...samples].sort((a, b) => a - b)[1] });
