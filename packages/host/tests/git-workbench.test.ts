import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCommitDraftContext,
  checkoutWorkspaceBranch,
  commitWorkspaceChanges,
  createWorkspaceBranch,
  discardWorkspacePaths,
  listWorkspaceBranches,
  readWorkspaceGitStatus,
  sanitizeGitRelativePath,
  stageWorkspacePaths,
  unstageWorkspacePaths,
} from '../src/host/worktree/git-workbench.js';

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

describe('M1 · 宿主轻量化 Git 工作台服务', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('覆盖状态、暂存/取消暂存、丢弃、分支切换、提交与 AI 提交上下文，且拦截越界路径', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-git-wb-'));
    dirs.push(repo);

    git(repo, ['init']);
    git(repo, ['config', 'user.name', 'Test User']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repo, 'README.md'), '# init\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'Use conventional commits.\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: initial commit']);

    expect(() => sanitizeGitRelativePath(repo, '../escape.txt')).toThrow();
    expect(() => sanitizeGitRelativePath(repo, '.git/config')).toThrow();
    expect(() => sanitizeGitRelativePath(repo, '.')).toThrow();
    expect(() => sanitizeGitRelativePath(repo, './.git/config')).toThrow();
    expect(() => sanitizeGitRelativePath(repo, '.GIT/hooks/pre-commit')).toThrow();
    expect(() => sanitizeGitRelativePath(repo, ':(glob)**')).toThrow();

    fs.writeFileSync(
      path.join(repo, 'README.md'),
      '# updated\nAPI_KEY=sk-1234567890abcdef\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'temp.txt'), 'temp\n', 'utf8');

    // 伪造 untracked: true 企图删除已跟踪文件必须被后端拒绝
    await expect(
      discardWorkspacePaths(repo, [{ path: 'README.md', untracked: true }]),
    ).rejects.toThrow();
    expect(fs.existsSync(path.join(repo, 'README.md'))).toBe(true);

    const s1 = await readWorkspaceGitStatus(repo);
    expect(s1.isGitRepo).toBe(true);
    expect(s1.files.some((f) => f.path === 'README.md' && f.unstaged)).toBe(true);
    expect(s1.files.some((f) => f.path === 'temp.txt' && f.status === 'untracked')).toBe(true);

    await stageWorkspacePaths(repo, ['README.md']);
    const s2 = await readWorkspaceGitStatus(repo);
    expect(s2.files.some((f) => f.path === 'README.md' && f.staged)).toBe(true);

    const draftCtx = await buildCommitDraftContext(repo, 'staged');
    expect(draftCtx.guidelines).toContain('conventional commits');
    expect(draftCtx.recentCommits[0]).toContain('initial commit');
    expect(draftCtx.diffSummary).toContain('README.md');
    expect(draftCtx.diffSummary).not.toContain('sk-1234567890abcdef');
    expect(draftCtx.diffSummary).toContain('[REDACTED]');

    await unstageWorkspacePaths(repo, ['README.md']);
    await discardWorkspacePaths(repo, [{ path: 'temp.txt', untracked: true }]);
    expect(fs.existsSync(path.join(repo, 'temp.txt'))).toBe(false);

    // 丢弃已跟踪文件未暂存改动后内容应恢复为 HEAD 版本
    await discardWorkspacePaths(repo, [{ path: 'README.md', untracked: false }]);
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8').trim()).toBe('# init');

    fs.writeFileSync(path.join(repo, 'README.md'), '# updated cleanly\n', 'utf8');
    await stageWorkspacePaths(repo, ['README.md']);
    const commitRes = await commitWorkspaceChanges(repo, 'docs: update readme');
    expect(commitRes.hash.length).toBeGreaterThan(3);

    await createWorkspaceBranch(repo, 'feat/demo');
    const branches = await listWorkspaceBranches(repo);
    expect(branches.current).toBe('feat/demo');
    expect(branches.branches).toContain('feat/demo');

    const prevBranch = branches.branches.find((b) => b !== 'feat/demo')!;
    await checkoutWorkspaceBranch(repo, prevBranch);
    expect((await listWorkspaceBranches(repo)).current).toBe(prevBranch);
  });

  it('文件换成同名目录后，单独或混合暂存均不得收录子文件或部分写入索引', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-dir-'));
    dirs.push(repo);
    git(repo, ['init']);
    const target = path.join(repo, 'file');
    fs.writeFileSync(target, 'old');
    await stageWorkspacePaths(repo, ['file']);
    const before = (await readWorkspaceGitStatus(repo)).indexVersion;
    fs.unlinkSync(target);
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'child'), 'private');
    fs.writeFileSync(path.join(repo, 'other'), 'other');
    for (const paths of [['file'], ['other', 'file']]) {
      await expect(stageWorkspacePaths(repo, paths)).rejects.toMatchObject({
        code: 'GIT_PATH_INVALID',
      });
      expect((await readWorkspaceGitStatus(repo)).indexVersion).toBe(before);
    }
    await stageWorkspacePaths(repo, ['file/child']);
    expect(
      (await readWorkspaceGitStatus(repo)).files.some((f) => f.path === 'file/child' && f.staged),
    ).toBe(true);
  });

  it('同名标签不改变可切换的分支名，超过一页时当前分支与分页结果均准确', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-refs-'));
    dirs.push(repo);
    git(repo, ['init', '-b', 'z-main']);
    git(repo, [
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=Test',
      'commit',
      '--allow-empty',
      '-m',
      'initial',
    ]);
    const names = Array.from({ length: 500 }, (_, i) => `b${String(i).padStart(3, '0')}`);
    execFileSync('git', ['update-ref', '--stdin'], {
      cwd: repo,
      input: names.map((name) => `create refs/heads/${name} HEAD\n`).join(''),
    });
    git(repo, ['tag', 'b000']);
    const first = await listWorkspaceBranches(repo);
    expect(first).toEqual({ current: 'z-main', branches: names, nextOffset: 500 });
    expect(await listWorkspaceBranches(repo, first.nextOffset)).toEqual({
      current: 'z-main',
      branches: ['z-main'],
    });
    await checkoutWorkspaceBranch(repo, first.branches[0]!);
    expect((await listWorkspaceBranches(repo)).current).toBe('b000');
  });

  it('切换分支不得覆盖当前分支忽略的本地文件', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-ignore-'));
    dirs.push(repo);
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'fixture@example.com']);
    git(repo, ['config', 'user.name', 'Test']);
    const file = path.join(repo, 'config.local');
    fs.writeFileSync(file, 'tracked');
    await stageWorkspacePaths(repo, ['config.local']);
    await commitWorkspaceChanges(repo, 'tracked');
    await createWorkspaceBranch(repo, 'local');
    fs.unlinkSync(file);
    fs.writeFileSync(path.join(repo, '.gitignore'), 'config.local\n');
    await stageWorkspacePaths(repo, ['config.local', '.gitignore']);
    await commitWorkspaceChanges(repo, 'ignore local config');
    fs.writeFileSync(file, 'private');
    await expect(checkoutWorkspaceBranch(repo, 'main')).rejects.toThrow();
    expect((await readWorkspaceGitStatus(repo)).branch).toBe('local');
    expect(fs.readFileSync(file, 'utf8')).toBe('private');
  });

  it('只允许逐文件丢弃，不递归删除忽略项，子工作区无法读取父仓库', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-leaf-'));
    dirs.push(repo);
    git(repo, ['init']);
    fs.mkdirSync(path.join(repo, 'temp'));
    fs.writeFileSync(path.join(repo, '.gitignore'), '*.local\n');
    for (const name of ['item', ' item', 'keep.local'])
      fs.writeFileSync(path.join(repo, 'temp', name), 'ok');
    const status = await readWorkspaceGitStatus(repo);
    expect(status.files.map((f) => f.path)).toContain('temp/item');
    for (const name of ['temp', 'temp/', 'temp/keep.local']) {
      await expect(
        discardWorkspacePaths(repo, [{ path: name, untracked: true }]),
      ).rejects.toThrow();
    }
    await discardWorkspacePaths(repo, [{ path: 'temp/ item', untracked: true }]);
    expect(fs.readdirSync(path.join(repo, 'temp')).sort()).toEqual(['item', 'keep.local']);
    await expect(buildCommitDraftContext(path.join(repo, 'temp'), 'all')).rejects.toThrow('根目录');
    await expect(readWorkspaceGitStatus(path.join(repo, 'temp'))).rejects.toThrow('根目录');
    if (process.platform !== 'win32') {
      const nested = path.join(repo, '\nproject');
      fs.mkdirSync(nested);
      await expect(readWorkspaceGitStatus(nested)).rejects.toThrow('根目录');
    }
    expect(sanitizeGitRelativePath(repo, ' prefixed.txt')).toBe(' prefixed.txt');
    if (process.platform !== 'win32') expect(sanitizeGitRelativePath(repo, 'a\\b')).toBe('a\\b');
  });

  it('暂存内容变化后拒绝旧请求，取消重命名同时还原索引两端', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-index-'));
    dirs.push(repo);
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'fixture@example.test']);
    git(repo, ['config', 'user.name', 'Fixture']);
    fs.writeFileSync(path.join(repo, 'old'), 'abc');
    await stageWorkspacePaths(repo, ['old']);
    const status = await readWorkspaceGitStatus(repo);
    fs.writeFileSync(path.join(repo, 'old'), 'def');
    await stageWorkspacePaths(repo, ['old']);
    await expect(
      commitWorkspaceChanges(repo, 'stale', undefined, {
        indexVersion: status.indexVersion!,
        branch: status.branch,
      }),
    ).rejects.toThrow('暂存区');
    await commitWorkspaceChanges(repo, 'baseline');
    git(repo, ['mv', 'old', 'new']);
    expect((await readWorkspaceGitStatus(repo)).files[0]?.originalPath).toBe('old');
    await unstageWorkspacePaths(repo, ['new']);
    expect((await readWorkspaceGitStatus(repo)).files.some((f) => f.staged)).toBe(false);
  });

  it('列表超限时拒绝提交，保留全部索引', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-truncated-'));
    dirs.push(repo);
    git(repo, ['init']);
    for (let i = 0; i < 2001; i++) fs.writeFileSync(path.join(repo, `file-${i}`), 'sample');
    git(repo, ['add', '.']);
    const state = await readWorkspaceGitStatus(repo);
    expect(state.truncated).toBe(true);
    expect(state.files).toHaveLength(2000);
    await expect(commitWorkspaceChanges(repo, 'partial')).rejects.toThrow('列表不完整');
    expect(
      execFileSync('git', ['ls-files'], { cwd: repo, encoding: 'utf8' }).trim().split('\n'),
    ).toHaveLength(2001);
  }, 30000);
});
