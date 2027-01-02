import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type AgentSession, PathSandbox, type SwarmClaim, isSamePath } from '@kiturone/kapibala';
import { redactCommonSecrets } from '../redaction.js';
import { runWorktreeGit } from '../worktree/git-exec.js';
import type { WorktreeService } from '../worktree/service.js';
import type { SwarmWriteScope } from './application.js';
import type { SwarmRecord } from './service.js';

/** 一人一文件，当前版本只准编辑已有普通文件。摘要绑定审批时实际读到的内容。 */
export interface SwarmBaseline {
  commit: string;
  ref: string;
  targets: { member: string; path: string; hash: string }[];
}

/** 账本仅保存可重新验证的引用。补丁与源码留在项目受管工作树内。 */
export interface SwarmArtifact {
  id: string;
  branch: string;
  member: string;
  generation: number;
  digest: string;
}

function digest(data: Buffer | string) {
  return createHash('sha256').update(data).digest('hex');
}

/** 限制可移植路径语法，拒绝设备名、内部目录、凭据、ADS、通配符和目录归一化。 */
function validatePath(file: string) {
  if (
    !file ||
    file.length > 240 ||
    file.normalize('NFC') !== file ||
    file
      .split('/')
      .some(
        (part) =>
          !part ||
          /^[. ]|[. ]$|[<>:"\\|?*~\p{Cc}\p{Cf}]/u.test(part) ||
          /^(?:con|prn|aux|nul|com\d|lpt\d|node_modules)(?:\.|$)/i.test(part),
      ) ||
    /(?:^|\/)(?:id_(?:rsa|ed25519)|credentials|secrets?|passwords?)(?:\.|$)|\.(?:pem|key|p12|pfx|jks)$/i.test(
      file,
    )
  )
    throw new Error('SWARM_UNSAFE_PATH');
}

/** 逐段核对真实文件与声明大小写，阻断符号链接、硬链接和短路径别名。 */
function regular(root: string, file: string) {
  validatePath(file);
  let current = root;
  for (const part of file.split('/')) {
    if (!fs.readdirSync(current).includes(part)) throw new Error('SWARM_UNSAFE_PATH');
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('SWARM_UNSAFE_PATH');
  }
  const stat = fs.lstatSync(current);
  const safe = new PathSandbox({ workspaceRoot: root }).resolveSafePath(file);
  if (
    !isSamePath(fs.realpathSync.native(current), safe) ||
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size > 512 * 1024
  )
    throw new Error('SWARM_UNSAFE_PATH');
  return current;
}

function read(root: string, file: string) {
  const data = fs.readFileSync(regular(root, file));
  if (data.includes(0) || !Buffer.from(data.toString('utf8')).equals(data))
    throw new Error('SWARM_BINARY');
  return data;
}

async function git(root: string, ...args: string[]) {
  const result = await runWorktreeGit({
    cwd: root,
    args: ['--literal-pathspecs', ...args],
    maxStdoutBytes: 65536,
  });
  if (result.stdoutTruncated) throw new Error('SWARM_BASE_CHANGED');
  return result.stdout.toString('utf8');
}

/** 并行计划只在可信主仓中生效。每次新的派发都重新检查提交、目标文件和父权限。 */
export class SwarmIsolation {
  constructor(
    private readonly session: AgentSession,
    private readonly trees: WorktreeService,
    private readonly active: () => boolean,
    private readonly isTrusted: () => boolean = () => true,
  ) {}

  private check() {
    if (
      !this.active() ||
      !this.isTrusted() ||
      this.session.getMode() === 'Plan' ||
      this.session.getPermissionMode?.() === 'plan' ||
      !this.session.tools.list().some((t) => t.name === 'edit_file') ||
      this.session
        .getPermissionRules()
        .some(
          (rule) =>
            rule.action === 'deny' && (rule.capability === 'fs:write' || rule.tool === 'edit_file'),
        ) ||
      this.session
        .getSessionPermissionRules?.()
        .some(
          (rule) =>
            rule.effect === 'deny' &&
            (rule.action === '*' || rule.action === 'edit_file' || rule.action === 'write_file'),
        )
    )
      throw new Error('SWARM_WRITE_DENIED');
  }

  /** 主仓可保留不相干的本地修改，预览中的执行环境只包含已提交内容；支持传入自定义写者成员名映射。 */
  async baseline(files: string[], memberNames?: readonly string[]): Promise<SwarmBaseline> {
    this.check();
    if (
      !files.length ||
      files.length > 3 ||
      new Set(files.map((v) => v.toLowerCase())).size !== files.length
    )
      throw new Error('SWARM_OVERLAP');
    const root = this.session.workspaceRoot;
    for (const file of files) {
      validatePath(file);
      this.session.sandbox.resolveSafePath(file);
    }
    if (
      !fs.lstatSync(path.join(root, '.git'), { throwIfNoEntry: false })?.isDirectory() ||
      fs.lstatSync(path.join(root, '.worktreeinclude'), { throwIfNoEntry: false }) ||
      !isSamePath((await git(root, 'rev-parse', '--show-toplevel')).trim(), root)
    )
      throw new Error('SWARM_MAIN_REPO_REQUIRED');
    const commit = (await git(root, 'rev-parse', '--verify', 'HEAD')).trim();
    const tracked = (await git(root, 'ls-files', '-z', '--', ...files)).split('\0');
    if (
      !/^[a-f0-9]{40}$/.test(commit) ||
      files.some((file) => !tracked.includes(file)) ||
      (await git(root, 'status', '--porcelain=v1', '-z', '--', ...files))
    )
      throw new Error('SWARM_BASE_CHANGED');
    return {
      commit,
      ref: (await git(root, 'rev-parse', '--abbrev-ref', 'HEAD')).trim(),
      targets: files.map((file, i) => ({
        path: file,
        member: memberNames?.[i] ?? `worker-${i + 1}`,
        hash: digest(read(root, file)),
      })),
    };
  }

  private async recheck(base: SwarmBaseline) {
    const latest = await this.baseline(
      base.targets.map((t) => t.path),
      base.targets.map((t) => t.member),
    );
    if (JSON.stringify(latest) !== JSON.stringify(base)) throw new Error('SWARM_BASE_CHANGED');
  }

  /** 只信任当前项目登记的原分支与双向回链，不消费模型传来的工作树路径。 */
  private root(base: SwarmBaseline, ref: Pick<SwarmArtifact, 'id' | 'branch'>) {
    const record = this.trees.get(ref.id);
    if (
      !record ||
      record.branch !== ref.branch ||
      record.baseCommit !== base.commit ||
      !isSamePath(this.session.workspaceRoot, record.projectRoot) ||
      isSamePath(this.session.workspaceRoot, record.worktreePath) ||
      !this.trees.verifyLink(record.projectRoot, record.worktreePath)
    )
      throw new Error('SWARM_UNBOUND_TREE');
    return record.worktreePath;
  }

  /** 基线、实际 Diff、文件字节及其所属代次共同决定产物身份。 */
  private async collect(
    base: SwarmBaseline,
    ref: Omit<SwarmArtifact, 'digest'>,
    inputs: string[] = [],
  ) {
    const root = this.root(base, ref);
    const isReviewer =
      ref.member === 'verifier' || !base.targets.some((t) => t.member === ref.member);
    const targets = base.targets.filter((t) => isReviewer || t.member === ref.member);
    const diff = await this.trees.diff(ref.id);
    if (
      diff.truncated ||
      diff.baseCommit !== base.commit ||
      diff.headCommit !== base.commit ||
      diff.files.length !== targets.length ||
      !targets.length ||
      (await git(root, 'symbolic-ref', '--short', 'HEAD')).trim() !== ref.branch
    )
      throw new Error('SWARM_INVALID_DIFF');
    const files = targets.map((t) => {
      const entry = diff.files.find((v) => v.path === t.path);
      if (
        !entry ||
        entry.status !== 'modified' ||
        entry.binary ||
        entry.truncated ||
        !entry.patch ||
        redactCommonSecrets(entry.patch) !== entry.patch ||
        /[\p{Cc}\p{Cf}]/u.test(entry.patch.replace(/[\n\r\t]/g, ''))
      )
        throw new Error('SWARM_INVALID_DIFF');
      const data = read(root, t.path);
      if (digest(data) === t.hash) throw new Error('SWARM_EMPTY_DIFF');
      return { path: t.path, data, patch: entry.patch };
    });
    const patch = files.map((v) => v.patch).join('\n');
    if (Buffer.byteLength(patch) > 48000) throw new Error('SWARM_PATCH_TOO_LARGE');
    const { member, generation, id, branch } = ref;
    const hash = digest(
      JSON.stringify([
        base,
        id,
        branch,
        member,
        generation,
        inputs,
        patch,
        files.map((v) => digest(v.data)),
      ]),
    );
    return { files, patch, artifact: { id, branch, member, generation, digest: hash } };
  }

  private async workers(run: SwarmRecord) {
    const base = run.isolation!;
    return Promise.all(
      base.targets.map(async (t) => {
        const task = run.state.tasks.find((v) => v.member === t.member);
        const prior = run.artifacts?.find(
          (a) => a.member === t.member && a.generation === task?.generation,
        );
        if (!prior || task?.phase !== 'submitted') throw new Error('SWARM_MISSING_ARTIFACT');
        const actual = await this.collect(base, prior);
        if (actual.artifact.digest !== prior.digest) throw new Error('SWARM_ARTIFACT_CHANGED');
        return actual;
      }),
    );
  }

  /** 每次派发新建一个工作树。返工保留旧副本，验证者在独立副本检查所有当前版本。 */
  async prepare(run: SwarmRecord, claim: SwarmClaim, signal: AbortSignal) {
    const base = run.isolation!;
    await this.recheck(base);
    const verifying = claim.role === 'verifier' || claim.role === 'stage_reviewer';
    const target = base.targets.find((t) => t.member === claim.member);
    if (!target && !verifying) throw new Error('SWARM_MISSING_TARGET');
    const previous = run.artifacts
      ?.slice()
      .reverse()
      .find((a) => a.member === claim.member);
    const inputs = verifying
      ? await this.workers(run)
      : previous
        ? [await this.collect(base, previous)]
        : [];
    if (!verifying && previous && inputs[0]?.artifact.digest !== previous.digest)
      throw new Error('SWARM_ARTIFACT_CHANGED');
    const check = () => {
      this.check();
      signal.throwIfAborted();
    };
    check();
    const { binding, copiedIncludeFiles } = await this.trees.create({
      projectRoot: this.session.workspaceRoot,
      baseRef: base.commit,
      name: `swarm-${run.id.slice(0, 8)}-${claim.member}-${claim.generation}`,
    });
    try {
      check();
      const ref = {
        id: binding.id,
        branch: binding.branch,
        member: claim.member,
        generation: claim.generation,
      };
      const root = this.root(base, ref);
      if (copiedIncludeFiles.length) throw new Error('SWARM_UNSAFE_PATH');
      for (const t of base.targets)
        if (digest(read(root, t.path)) !== t.hash) throw new Error('SWARM_BASE_CHANGED');
      for (const item of inputs) {
        const file = item.files[0]!;
        fs.writeFileSync(regular(root, file.path), file.data);
      }
      const versions = inputs.map((item) => item.artifact.digest);
      const integration = verifying ? await this.collect(base, ref, versions) : undefined;
      if (
        integration &&
        inputs.some((v, i) => !v.files[0]!.data.equals(integration.files[i]!.data))
      )
        throw new Error('SWARM_INTEGRATION_MISMATCH');
      check();
      return {
        root,
        file: target?.path,
        patch: integration?.patch,
        guardTool: (name: string, input: Record<string, unknown>) => {
          check();
          if (this.root(base, ref) !== root) throw new Error('SWARM_UNBOUND_TREE');
          if (['read_file', 'glob', 'grep'].includes(name)) return;
          if (!target || name !== 'edit_file' || input.path !== target.path)
            throw new Error('SWARM_SCOPE_DENIED');
          regular(root, target.path);
        },
        finish: async () => {
          check();
          await this.recheck(base);
          if (verifying) await this.workers(run);
          const actual = await this.collect(base, ref, verifying ? versions : []);
          if (!verifying && inputs[0]?.files[0]?.data.equals(actual.files[0]!.data))
            throw new Error('SWARM_UNCHANGED_REVISION');
          if (integration && integration.artifact.digest !== actual.artifact.digest)
            throw new Error('SWARM_ARTIFACT_CHANGED');
          check();
          return actual.artifact;
        },
      };
    } catch (error) {
      await this.trees.remove({ id: binding.id, force: true }).catch(() => {});
      throw error;
    }
  }

  /** 展示前重新读取所有工作树。任何一份变化都会阻断旧组合的展示与后续使用。 */
  private async reviewed(run: SwarmRecord) {
    const base = run.isolation!;
    await this.recheck(base);
    const workers = await this.workers(run);
    const task = run.state.tasks.find((t) => t.role === 'verifier')!;
    const reviewed = run.artifacts?.find(
      (a) => a.member === task.member && a.generation === task.generation,
    );
    if (!reviewed || task.phase !== 'submitted') throw new Error('SWARM_MISSING_ARTIFACT');
    const { files, patch, artifact } = await this.collect(
      base,
      reviewed,
      workers.map((w) => w.artifact.digest),
    );
    if (artifact.digest !== reviewed.digest) throw new Error('SWARM_ARTIFACT_CHANGED');
    return { files, patch, artifact };
  }

  /** 对外只展示补丁与摘要，原文件字节仅供本地写入。 */
  async diff(run: SwarmRecord) {
    const { files, patch, artifact } = await this.reviewed(run);
    const parts = files.map(({ path, patch }, index) => ({
      path,
      patch,
      member: run.isolation!.targets[index]!.member,
    }));
    return { patch, artifact, parts };
  }

  /** 先在组合工作树中确认文件存在，避免输入错误消费预览或锁死测试选择。 */
  assertTestFile(run: SwarmRecord, digest: string, file: string) {
    const verifierMember = run.state.tasks.find((t) => t.role === 'verifier')?.member ?? 'verifier';
    const artifact = run.artifacts?.find((a) => a.member === verifierMember && a.digest === digest);
    if (!artifact || !run.isolation) throw new Error('SWARM_ARTIFACT_CHANGED');
    regular(this.root(run.isolation, artifact), file);
  }

  /** 审批前后及退出时复验组合身份。测试仅在已复核的副本中运行，副本被改写即作废。 */
  async test(run: SwarmRecord, file: string, command: string, digest: string, signal: AbortSignal) {
    const { artifact } = await this.reviewed(run);
    const root = this.root(run.isolation!, artifact);
    const fence = this.trees.coordinator.acquireRemovalFence(root, 'swarm.verify');
    try {
      const assertCurrent = async () => {
        signal.throwIfAborted();
        if (
          (await this.reviewed(run)).artifact.digest !== digest ||
          this.root(run.isolation!, artifact) !== root
        )
          throw new Error('SWARM_ARTIFACT_CHANGED');
        regular(root, file);
        this.check();
        signal.throwIfAborted();
      };
      await assertCurrent();
      const result = await this.session.runVerification(root, command, signal, assertCurrent);
      await assertCurrent();
      return { result, testPath: regular(root, file) };
    } finally {
      fence.release();
    }
  }

  /** 排他保护整个验证与写入窗口。撤销仅依赖本地检查点，不依赖仍存在的成员工作树。 */
  async withWriteScope(
    run: SwarmRecord,
    expected: string,
    undo: boolean,
    write: (scope: SwarmWriteScope) => void,
  ) {
    this.check();
    const base = run.isolation!;
    const root = this.session.workspaceRoot;
    const fence = this.trees.coordinator.acquireRemovalFence(root, 'swarm.apply');
    try {
      const reviewed = undo ? undefined : await this.reviewed(run);
      if (reviewed && reviewed.artifact.digest !== expected)
        throw new Error('SWARM_ARTIFACT_CHANGED');
      const targets = base.targets.map((t) => t.path);
      for (const file of targets) validatePath(file);
      if (
        (await git(root, 'rev-parse', '--verify', 'HEAD')).trim() !== base.commit ||
        (await git(root, 'rev-parse', '--abbrev-ref', 'HEAD')).trim() !== base.ref ||
        (await git(root, 'diff', '--cached', '--name-only', '-z', 'HEAD', '--', ...targets))
      )
        throw new Error('SWARM_BASE_CHANGED');
      this.check();
      write({
        base,
        files: reviewed?.files,
        target: (file) => {
          this.check();
          this.session.sandbox.resolveSafePath(file);
          return regular(root, file);
        },
      });
    } finally {
      fence.release();
    }
  }
}
