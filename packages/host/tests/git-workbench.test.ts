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
});
