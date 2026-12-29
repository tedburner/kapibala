import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PathSandbox, isSamePath } from '@kiturone/kapibala';
import { redactCommonSecrets } from '../redaction.js';
import { writeTextFileAtomic } from '../resource/file-lock.js';
import { runWorktreeGit } from '../worktree/git-exec.js';

const skip =
  /^(?:\.|node_modules$|vendor$|dist$|build$|target$|coverage$|__pycache__$|_logs$|(?:id_(?:rsa|ed25519)|credentials?|secrets?|passwords?|tokens?)(?:\.|$))|\.(?:pem|key|p12|pfx|jks|kdbx|env)$/i;

/** 非仓库仅遍历可见普通文件。项目存在 Git 元数据时只按索引和未忽略清单取样，失败不得扩大范围。 */
async function files(root: string) {
  if (fs.existsSync(path.join(root, '.git'))) {
    const result = await runWorktreeGit({
      cwd: root,
      args: ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      maxStdoutBytes: 4 * 1024 * 1024,
    });
    if (result.stdoutTruncated) throw new Error('SWARM_SOURCE_LIMIT');
    return [...new Set(result.stdout.toString('utf8').split('\0').filter(Boolean))].sort();
  }
  const names: string[] = [];
  let visited = 0;
  async function walk(dir: string) {
    for (const entry of await fs.promises.readdir(path.join(root, dir), { withFileTypes: true })) {
      if (++visited > 30000) throw new Error('SWARM_SOURCE_LIMIT');
      if (skip.test(entry.name) || entry.isSymbolicLink()) continue;
      const file = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) names.push(file);
    }
  }
  await walk('');
  return names.sort();
}

/** 每次运行首次派发时创建私有文本副本。重启只能用内容相同的源码重建，禁止混用新旧报告。 */
export class FrozenSource {
  private active?: { id: string; pending: Promise<string> };
  constructor(
    private readonly root: string,
    private readonly dir: string,
  ) {}
  /** 同一运行的并发认领复用创建中的副本，不依赖任一成员的取消信号。 */
  get(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('SWARM_SOURCE_ID');
    if (this.active?.id !== id) {
      this.release();
      const pending = this.capture(id);
      this.active = { id, pending };
      void pending.catch(() => {
        if (this.active?.pending === pending) this.active = undefined;
      });
    }
    return this.active.pending;
  }
  /** 只回收本实例通过 mkdtemp 创建的目录，物理路径被替换时保留现场。 */
  release() {
    const prior = this.active;
    this.active = undefined;
    if (prior) void prior.pending.then((root) => this.remove(root)).catch(() => {});
  }
  private remove(root: string) {
    if (
      path.dirname(root) === this.dir &&
      !fs.lstatSync(root).isSymbolicLink() &&
      fs.realpathSync.native(root) ===
        path.join(fs.realpathSync.native(this.dir), path.basename(root))
    )
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 2 });
  }
  private async capture(id: string) {
    const pin = path.join(this.dir, `${id}.source`);
    const physical = fs.realpathSync.native(this.root);
    const sandbox = new PathSandbox({ workspaceRoot: physical });
    const hash = createHash('sha256');
    let total = 0;
    const names = await files(physical);
    if (names.length > 30000) throw new Error('SWARM_SOURCE_LIMIT');
    const copy = fs.mkdtempSync(path.join(this.dir, 'source-'));
    try {
      for (const name of names) {
        if (name.split('/').some((p) => !p || skip.test(p) || /[\\:\p{Cc}]/u.test(p))) continue;
        const from = path.join(physical, name);
        const stat = await fs.promises.lstat(from).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
        });
        if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) continue;
        if (
          fs.realpathSync.native(from) !== from ||
          !isSamePath(sandbox.resolveSafePath(name), from)
        )
          continue;
        const handle = await fs.promises.open(from, 'r');
        let data: Buffer;
        try {
          const opened = await handle.stat();
          if (
            opened.ino !== stat.ino ||
            opened.dev !== stat.dev ||
            opened.nlink !== 1 ||
            opened.size !== stat.size ||
            opened.mtimeMs !== stat.mtimeMs
          )
            throw new Error('SWARM_SOURCE_CHANGED');
          data = await handle.readFile();
          if (data.length !== stat.size || (await handle.stat()).mtimeMs !== stat.mtimeMs)
            throw new Error('SWARM_SOURCE_CHANGED');
        } finally {
          await handle.close();
        }
        if (data.includes(0)) continue;
        const text = data.toString('utf8');
        if (!Buffer.from(text).equals(data) || redactCommonSecrets(text) !== text) continue;
        total += data.length;
        if (total > 64 * 1024 * 1024) throw new Error('SWARM_SOURCE_LIMIT');
        const target = path.join(copy, name);
        await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await fs.promises.writeFile(target, data, { flag: 'wx', mode: 0o400 });
        hash.update(JSON.stringify([name, data.length])).update(data);
      }
      const digest = hash.digest('hex');
      if (fs.existsSync(pin)) {
        const st = fs.lstatSync(pin);
        if (!st.isFile() || st.nlink !== 1 || fs.readFileSync(pin, 'utf8') !== digest)
          throw new Error('SWARM_SOURCE_CHANGED');
      } else writeTextFileAtomic(pin, digest);
      return copy;
    } catch (error) {
      this.remove(copy);
      throw error;
    }
  }
}
