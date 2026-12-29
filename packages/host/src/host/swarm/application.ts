import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeTextFileAtomic } from '../resource/file-lock.js';
import type { SwarmBaseline } from './isolation.js';

/** 写前持久化变更身份。意外退出只允许按检查点核对和恢复，不能自动重放。 */
export interface SwarmApplication {
  status: 'applying' | 'applied' | 'reverting' | 'reverted' | 'conflict';
  digest: string;
  checkpoint: string;
  hashes: string[];
}

/** 来源文件按已验收的顺序排列。每次取目标都要重新验证权限与物理路径。 */
export interface SwarmWriteScope {
  base: SwarmBaseline;
  target: (file: string) => string;
  files?: { path: string; data: Buffer }[];
}

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function checked(file: string, expected: string) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024)
    throw new Error('SWARM_TARGET_CHANGED');
  const data = fs.readFileSync(file);
  if (hash(data) !== expected) throw new Error('SWARM_TARGET_CHANGED');
  return { data, mode: stat.mode & 0o777 };
}

/** 同目录暂存并保留权限位，替换前再次核对原始字节，拒绝跟随新出现的链接。 */
function replace(scope: SwarmWriteScope, file: string, expected: string, content: Buffer) {
  const target = scope.target(file);
  const { mode } = checked(target, expected);
  const temp = path.join(path.dirname(target), `.swarm-${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, content);
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (scope.target(file) !== target || checked(target, expected).mode !== mode)
      throw new Error('SWARM_TARGET_CHANGED');
    fs.renameSync(temp, target);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

/** 在项目写入锁及运行锁内同步执行。仅撤销已由本次替换、且字节仍一致的文件。 */
export function applyFiles(
  scope: SwarmWriteScope,
  dir: string,
  digest: string,
  prior: SwarmApplication | undefined,
  persist: (receipt: SwarmApplication | undefined) => void,
) {
  const { base, files } = scope;
  const checkpoint = prior?.checkpoint ?? randomUUID();
  if (!/^[a-f0-9-]{36}$/.test(checkpoint)) throw new Error('SWARM_INVALID_CHECKPOINT');
  const location = path.join(dir, checkpoint);
  const receipt: SwarmApplication = {
    checkpoint,
    digest,
    status: prior ? 'reverting' : 'applying',
    hashes: prior?.hashes ?? files!.map((v) => hash(v.data)),
  };
  const changes = base.targets.map((t, i) => {
    const after = receipt.hashes[i]!;
    const filename = path.join(location, String(i));
    if (prior) {
      const original = checked(filename, t.hash).data;
      if (prior.status !== 'applied' && hash(fs.readFileSync(scope.target(t.path))) === t.hash)
        return;
      const current = checked(scope.target(t.path), after);
      return { path: t.path, before: current.data, next: original };
    }
    const next = files![i]!;
    if (next.path !== t.path) throw new Error('SWARM_INVALID_DIFF');
    const original = checked(scope.target(t.path), t.hash).data;
    return { path: t.path, before: original, next: next.data };
  });
  if (!prior) {
    fs.mkdirSync(location, { mode: 0o700 });
    for (const [i, entry] of changes.entries())
      writeTextFileAtomic(path.join(location, String(i)), entry!.before.toString('utf8'));
  }
  persist(receipt);
  const completed: NonNullable<(typeof changes)[number]>[] = [];
  try {
    for (const entry of changes) {
      if (!entry) continue;
      replace(scope, entry.path, hash(entry.before), entry.next);
      completed.push(entry);
    }
    for (const entry of completed) checked(scope.target(entry.path), hash(entry.next));
    persist({ ...receipt, status: prior ? 'reverted' : 'applied' });
  } catch {
    let conflict = false;
    for (const entry of completed.reverse()) {
      try {
        replace(scope, entry.path, hash(entry.next), entry.before);
      } catch {
        conflict = true;
      }
    }
    persist(
      conflict
        ? { ...receipt, status: 'conflict' }
        : prior
          ? { ...receipt, status: prior.status }
          : undefined,
    );
    throw new Error(conflict ? 'SWARM_RECOVERY_REQUIRED' : 'SWARM_APPLY_ROLLED_BACK');
  }
}
