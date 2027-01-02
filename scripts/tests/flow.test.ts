import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateBranchVerifyRuns,
  formatBranchVerifyFailure,
  planReleaseBranch,
} from '../flow-release-gate.js';
import {
  bumpCliVersionSource,
  bumpPackageJson,
  chooseBranchBase,
  developmentBranchName,
  isGreaterVersion,
  parseTargetVersion,
  planLocalVerificationMode,
  planMainSync,
  planMobileTypecheck,
  prepareVersionBump,
  releaseNotesSkeleton,
  resolveTargetBranchName,
  restoreVersionBump,
  sanitizeBranchName,
  sanitizeTopic,
} from '../flow.js';
import { toolchainEnv } from '../process-env.mjs';
import { validateReleaseNotes } from '../release.js';

const temporaryRoots: string[] = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('branch naming', () => {
  it('uses local main when fetching fails even if a stale remote tracking ref exists', () => {
    expect(chooseBranchBase(false, true)).toBe('main');
    expect(chooseBranchBase(true, true)).toBe('origin/main');
    expect(chooseBranchBase(true, false)).toBe('main');
  });
  it('sanitizes topics while keeping CJK letters', () => {
    expect(sanitizeTopic('Fix Login Flow!')).toBe('fix-login-flow');
    expect(sanitizeTopic('  历史会话 压缩  ')).toBe('历史会话-压缩');
    expect(sanitizeTopic('a__b')).toBe('a-b');
    expect(sanitizeTopic('--leading..dots--')).toBe('leading.dots');
  });

  it('rejects empty topics and reserved suffixes', () => {
    expect(() => sanitizeTopic('!!!')).toThrow(/topic/i);
    expect(() => sanitizeTopic('abc.lock')).toThrow(/topic/i);
    expect(() => sanitizeBranchName('a..b')).toThrow(/branch/i);
    expect(sanitizeBranchName('-x')).toBe('x');
    expect(sanitizeBranchName('feat/demo')).toBe('feat/demo');
  });

  it('falls back to a timestamp slug when no topic is given', () => {
    const now = new Date('2026-10-05T11:48:00');
    expect(developmentBranchName('feat', undefined, now)).toBe('feat/2026-10-05-1148');
    expect(developmentBranchName('fix', 'Patch Shell Detection')).toBe('fix/patch-shell-detection');
    expect(() => developmentBranchName('release', 'x')).toThrow(/prefix/i);
  });
});

describe('version selection', () => {
  it('derives the next version or accepts an explicit greater one', () => {
    expect(parseTargetVersion(undefined, '0.0.3')).toBe('0.0.4');
    expect(parseTargetVersion(undefined, '0.0.9')).toBe('0.0.10');
    expect(parseTargetVersion('v0.1.0', '0.0.3')).toBe('0.1.0');
    expect(parseTargetVersion('0.0.10', '0.0.9')).toBe('0.0.10');
    expect(parseTargetVersion('v0.1.0', '0.0.10')).toBe('0.1.0');
    expect(parseTargetVersion('0.10.0', '0.9.9')).toBe('0.10.0');
    expect(() => parseTargetVersion('0.0.3', '0.0.3')).toThrow(/greater/i);
    expect(() => parseTargetVersion('0.0.2', '0.0.3')).toThrow(/greater/i);
    expect(() => parseTargetVersion('0.00.10', '0.0.3')).toThrow(/version/i);
    expect(() => parseTargetVersion('abc', '0.0.3')).toThrow(/version/i);
  });

  it('compares versions numerically instead of lexicographically', () => {
    expect(isGreaterVersion('0.1.0', '0.0.9')).toBe(true);
    expect(isGreaterVersion('0.0.10', '0.0.9')).toBe(true);
    expect(isGreaterVersion('0.1.0', '0.0.10')).toBe(true);
    expect(isGreaterVersion('0.0.9', '0.0.10')).toBe(false);
    expect(isGreaterVersion('0.0.9007199254740993', '0.0.9007199254740992')).toBe(true);
    expect(isGreaterVersion('1.0.0', '0.9.9')).toBe(true);
    expect(isGreaterVersion('0.0.3', '0.0.3')).toBe(false);
  });
});

describe('version bumping', () => {
  it('prepares all changes before writing and leaves files intact when a source is invalid', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kapibala-flow-'));
    temporaryRoots.push(root);
    for (const file of [
      'package.json',
      'packages/core/package.json',
      'packages/mcp/package.json',
      'packages/cli/package.json',
      'packages/host/package.json',
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), '{"version":"0.0.3"}\n');
    }
    fs.mkdirSync(path.join(root, 'packages/cli/src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'packages/cli/src/version.ts'), 'invalid source\n');
    expect(() => prepareVersionBump(root, '0.0.4')).toThrow(/CLI_VERSION/);
    expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toBe('{"version":"0.0.3"}\n');
  });

  it('restores only files still containing the version bump', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kapibala-flow-'));
    temporaryRoots.push(root);
    for (const file of [
      'package.json',
      'packages/core/package.json',
      'packages/mcp/package.json',
      'packages/cli/package.json',
      'packages/host/package.json',
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), '{"version":"0.0.3"}\n');
    }
    fs.mkdirSync(path.join(root, 'packages/cli/src'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'packages/cli/src/version.ts'),
      "export const CLI_VERSION = '0.0.3';\n",
    );
    const changes = prepareVersionBump(root, '0.0.4');
    for (const change of changes) fs.writeFileSync(path.join(root, change.file), change.updated);
    fs.rmSync(path.join(root, 'packages/cli/package.json'));
    fs.writeFileSync(path.join(root, 'packages/cli/src/version.ts'), 'concurrent edit\n');
    expect(restoreVersionBump(root, changes)).toEqual([
      'packages/cli/package.json',
      'packages/cli/src/version.ts',
    ]);
    expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toBe('{"version":"0.0.3"}\n');
    expect(fs.readFileSync(path.join(root, 'packages/cli/src/version.ts'), 'utf8')).toBe(
      'concurrent edit\n',
    );
  });

  it('rewrites manifest version while preserving formatting', () => {
    const content =
      '{\n  "name": "kapibala-monorepo",\n  "version": "0.0.3",\n  "files": ["dist"],\n  "private": true\n}\n';
    expect(bumpPackageJson(content, '0.0.4')).toBe(
      '{\n  "name": "kapibala-monorepo",\n  "version": "0.0.4",\n  "files": ["dist"],\n  "private": true\n}\n',
    );
    expect(() => bumpPackageJson('{"name":"x"}', '0.0.4')).toThrow(/version/i);
  });

  it('rewrites the CLI display version and fails loudly when absent', () => {
    expect(bumpCliVersionSource("export const CLI_VERSION = '0.0.3';\n", '0.0.4')).toBe(
      "export const CLI_VERSION = '0.0.4';\n",
    );
    expect(() => bumpCliVersionSource('export const x = 1;\n', '0.0.4')).toThrow(/CLI_VERSION/i);
  });
});
it('版本事务同步协议与桌面版本但不扩大 npm 发布包集合', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-flow-desktop-'));
  temporaryRoots.push(root);
  for (const file of [
    'package.json',
    'packages/core/package.json',
    'packages/mcp/package.json',
    'packages/cli/package.json',
    'packages/host/package.json',
    'packages/protocol/package.json',
    'packages/desktop/package.json',
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), '{"version":"0.0.10"}\n');
  }
  fs.mkdirSync(path.join(root, 'packages/cli/src'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'packages/cli/src/version.ts'),
    "export const CLI_VERSION = '0.0.10';\n",
  );
  const changes = prepareVersionBump(root, '0.1.0');
  expect(changes).toHaveLength(8);
  expect(changes.find((item) => item.file === 'packages/protocol/package.json')?.updated).toContain(
    '0.1.0',
  );
  expect(changes.find((item) => item.file === 'packages/desktop/package.json')?.updated).toContain(
    '0.1.0',
  );
});

describe('release notes scaffold', () => {
  it('generates bilingual Added/Changed/Fixed release notes with logo header and blocks until placeholders are filled', () => {
    const skeleton = releaseNotesSkeleton('v0.1.7', 'v0.1.6');
    expect(skeleton).toContain(
      '<img src="../../assets/icon.png" alt="Kapibala Logo" width="96" height="96" />',
    );
    expect(skeleton).toContain('<h1>Kapibala v0.1.7</h1>');
    expect(skeleton).toContain('心如止水，稳定如初 —— AI Agent Harness');
    expect(skeleton).not.toContain('href="#english"');
    expect(skeleton).not.toContain('href="#简体中文"');
    expect(skeleton.indexOf('## English')).toBeGreaterThan(0);
    expect(skeleton.indexOf('## 简体中文')).toBeGreaterThan(skeleton.indexOf('## English'));
    expect(skeleton).toContain('### ✨ Added');
    expect(skeleton).toContain('### 🔄 Changed');
    expect(skeleton).toContain('### 🐛 Fixed');
    expect(skeleton).toContain('### ✨ 新增');
    expect(skeleton).toContain('### 🔄 变更');
    expect(skeleton).toContain('### 🐛 修复');
    expect(skeleton).not.toContain('## 接下来');
    expect(skeleton).not.toContain('## 详细变更');
    expect(skeleton).toContain('<summary>📦 Install & Verification / 安装与校验</summary>');
    expect(skeleton).toContain(
      '**Full Changelog**: https://github.com/tedburner/kapibala/compare/v0.1.6...v0.1.7',
    );
    expect(() => validateReleaseNotes(skeleton)).toThrow(/占位/);
  });
});

describe('main sync planning and version branch workflow', () => {
  it('fast-forwards local main when behind origin/main and preserves ahead local main', () => {
    expect(
      planMainSync({
        fetched: true,
        hasLocalMain: true,
        hasOriginMain: true,
        currentBranch: 'main',
        ahead: 0,
        behind: 2,
      }),
    ).toEqual({ action: 'ff_merge', base: 'main' });

    expect(
      planMainSync({
        fetched: true,
        hasLocalMain: true,
        hasOriginMain: true,
        currentBranch: 'v0.1.6',
        ahead: 0,
        behind: 1,
      }),
    ).toEqual({ action: 'ff_ref', base: 'main' });

    expect(
      planMainSync({
        fetched: true,
        hasLocalMain: true,
        hasOriginMain: true,
        currentBranch: 'main',
        ahead: 1,
        behind: 0,
      }),
    ).toEqual({ action: 'none', base: 'main', warning: 'ahead' });

    expect(
      planMainSync({
        fetched: false,
        hasLocalMain: true,
        hasOriginMain: true,
        currentBranch: 'main',
        ahead: 0,
        behind: 3,
      }),
    ).toEqual({ action: 'none', base: 'main', warning: 'offline' });

    expect(() =>
      planMainSync({
        fetched: true,
        hasLocalMain: true,
        hasOriginMain: true,
        currentBranch: 'main',
        ahead: 1,
        behind: 1,
      }),
    ).toThrow(/分叉/);
  });

  it('auto-infers next version branch and guards against stale or malformed version names', () => {
    expect(resolveTargetBranchName(undefined, '0.1.6')).toBe('v0.1.7');
    expect(resolveTargetBranchName(undefined, '0.1.19')).toBe('v0.1.20');
    expect(resolveTargetBranchName(undefined, '0.1.20')).toBe('v0.2.0');
    expect(resolveTargetBranchName('0.1.7', '0.1.6')).toBe('v0.1.7');
    expect(resolveTargetBranchName('v0.2.0', '0.1.6')).toBe('v0.2.0');
    expect(resolveTargetBranchName('hotfix/urgent-fix', '0.1.6')).toBe('hotfix/urgent-fix');
    expect(() => resolveTargetBranchName('v0.1.6', '0.1.6')).toThrow(/greater/i);
    expect(() => resolveTargetBranchName('0.1.5', '0.1.6')).toThrow(/greater/i);
    expect(() => resolveTargetBranchName('v0.01.7', '0.1.6')).toThrow(/version/i);
  });

  it('updates stale local main from origin/main before cutting a no-track version branch', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-flow-git-'));
    temporaryRoots.push(sandbox);
    const remoteDir = path.join(sandbox, 'origin.git');
    const upstreamDir = path.join(sandbox, 'upstream');
    const localDir = path.join(sandbox, 'local');

    const runGit = (cwd: string, args: string[]): string => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      }
      return res.stdout.trim();
    };

    runGit(sandbox, ['init', '--bare', '--initial-branch=main', remoteDir]);
    runGit(sandbox, ['clone', remoteDir, upstreamDir]);
    runGit(upstreamDir, ['config', 'user.email', 'test@example.com']);
    runGit(upstreamDir, ['config', 'user.name', 'Test']);

    for (const file of [
      'package.json',
      'packages/core/package.json',
      'packages/mcp/package.json',
      'packages/cli/package.json',
      'packages/host/package.json',
    ]) {
      fs.mkdirSync(path.dirname(path.join(upstreamDir, file)), { recursive: true });
      fs.writeFileSync(path.join(upstreamDir, file), '{"version":"0.1.6"}\n');
    }
    fs.mkdirSync(path.join(upstreamDir, 'packages/cli/src'), { recursive: true });
    fs.writeFileSync(
      path.join(upstreamDir, 'packages/cli/src/version.ts'),
      "export const CLI_VERSION = '0.1.6';\n",
    );
    runGit(upstreamDir, ['add', '.']);
    runGit(upstreamDir, ['commit', '-m', 'release 0.1.6']);
    runGit(upstreamDir, ['tag', 'v0.1.6']);
    runGit(upstreamDir, ['push', 'origin', 'main', '--tags']);

    // Clone local workspace, then advance origin/main in upstream so local main becomes behind by 1 commit.
    runGit(sandbox, ['clone', remoteDir, localDir]);
    runGit(localDir, ['config', 'user.email', 'test@example.com']);
    runGit(localDir, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(upstreamDir, 'README.md'), '# Updated on origin/main\n');
    runGit(upstreamDir, ['add', 'README.md']);
    runGit(upstreamDir, ['commit', '-m', 'docs update on main']);
    const latestOriginSha = runGit(upstreamDir, ['rev-parse', 'HEAD']);
    runGit(upstreamDir, ['push', 'origin', 'main']);

    const flowScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../flow.ts');
    const tsxBin = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../node_modules/tsx/dist/cli.mjs',
    );
    const execFlow = (args: string[]) =>
      spawnSync(process.execPath, [tsxBin, flowScript, ...args], {
        cwd: localDir,
        encoding: 'utf8',
        env: toolchainEnv(process.env, localDir),
      });

    // Rejects cutting a branch for an already-tagged version.
    const dupTag = execFlow(['branch', 'v0.1.6']);
    expect(dupTag.status).not.toBe(0);

    // Zero-arg `flow branch` fast-forwards local main AND cuts v0.1.7 with no upstream tracking.
    const ok = execFlow(['branch']);
    expect(ok.status, ok.stderr || ok.stdout).toBe(0);
    expect(runGit(localDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('v0.1.7');
    expect(runGit(localDir, ['rev-parse', 'main'])).toBe(latestOriginSha);
    expect(runGit(localDir, ['rev-parse', 'v0.1.7'])).toBe(latestOriginSha);
    const tracking = spawnSync('git', ['config', '--get', 'branch.v0.1.7.merge'], {
      cwd: localDir,
      encoding: 'utf8',
    });
    expect(tracking.status).not.toBe(0);

    // Regression: running `flow branch` while checked out on an older branch whose working tree
    // has a stale package.json (0.1.5) must still derive the next version from synced `main` (0.1.6 -> v0.1.8 after tag v0.1.7).
    runGit(upstreamDir, ['checkout', 'main']);
    fs.writeFileSync(path.join(upstreamDir, 'package.json'), '{"version":"0.1.7"}\n');
    runGit(upstreamDir, ['add', 'package.json']);
    runGit(upstreamDir, ['commit', '-m', 'release 0.1.7']);
    runGit(upstreamDir, ['tag', 'v0.1.7']);
    runGit(upstreamDir, ['push', 'origin', 'main', '--tags']);

    runGit(localDir, ['checkout', '-b', 'legacy-work']);
    fs.writeFileSync(path.join(localDir, 'package.json'), '{"version":"0.1.5"}\n');
    runGit(localDir, ['add', 'package.json']);
    runGit(localDir, ['commit', '-m', 'stale version in old branch']);

    const fromStaleBranch = execFlow(['branch']);
    expect(fromStaleBranch.status, fromStaleBranch.stderr || fromStaleBranch.stdout).toBe(0);
    expect(runGit(localDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('v0.1.8');
  });
});

describe('release mobile typecheck plan', () => {
  it('runs the mobile typecheck only when its dependencies are installed', () => {
    const root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-flow-mobile-')),
    );
    temporaryRoots.push(root);
    expect(planMobileTypecheck(root, false)).toBe('not-installed');
    expect(planMobileTypecheck(root, true)).toBe('skip');
    fs.mkdirSync(path.join(root, 'apps', 'mobile', 'node_modules'), { recursive: true });
    expect(planMobileTypecheck(root, false)).toBe('run');
  });
});

describe('three-stage release branch & CI verify gate', () => {
  it('plans release mode for main, matching version branch, and rejects mismatched version branch', () => {
    expect(planReleaseBranch('main', 'v0.1.11')).toEqual({ mode: 'on-main' });
    expect(planReleaseBranch('v0.1.11', 'v0.1.11')).toEqual({
      mode: 'from-dev-branch',
      sourceBranch: 'v0.1.11',
    });
    expect(planReleaseBranch('feat/remote', 'v0.1.11')).toEqual({
      mode: 'from-dev-branch',
      sourceBranch: 'feat/remote',
    });
    expect(() => planReleaseBranch('v0.1.12', 'v0.1.11')).toThrow(/不一致/);
    expect(() => planReleaseBranch('HEAD', 'v0.1.11')).toThrow(/分离 HEAD/);
  });

  it('requires an exact HEAD SHA completed success run on verify.yml', () => {
    const sha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const staleSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    expect(evaluateBranchVerifyRuns([], sha)).toEqual({ ok: false, reason: 'missing' });
    expect(
      evaluateBranchVerifyRuns(
        [{ databaseId: 1, status: 'completed', conclusion: 'success', headSha: staleSha }],
        sha,
      ),
    ).toEqual({ ok: false, reason: 'missing' });
    expect(
      evaluateBranchVerifyRuns(
        [
          {
            databaseId: 2,
            status: 'in_progress',
            conclusion: null,
            headSha: sha,
            url: 'https://example.test/runs/2',
          },
        ],
        sha,
      ),
    ).toEqual({
      ok: false,
      reason: 'pending',
      status: 'in_progress',
      url: 'https://example.test/runs/2',
    });
    expect(
      evaluateBranchVerifyRuns(
        [
          {
            databaseId: 3,
            status: 'completed',
            conclusion: 'failure',
            headSha: sha,
            url: 'https://example.test/runs/3',
          },
        ],
        sha,
      ),
    ).toEqual({
      ok: false,
      reason: 'failed',
      conclusion: 'failure',
      url: 'https://example.test/runs/3',
    });
    expect(
      evaluateBranchVerifyRuns(
        [
          { databaseId: 3, status: 'completed', conclusion: 'failure', headSha: sha },
          {
            databaseId: 4,
            status: 'completed',
            conclusion: 'success',
            headSha: sha,
            url: 'https://example.test/runs/4',
          },
        ],
        sha,
      ),
    ).toEqual({ ok: true, runId: 4, url: 'https://example.test/runs/4' });

    expect(formatBranchVerifyFailure('v0.1.11', sha, { ok: false, reason: 'missing' })).toContain(
      'gh workflow run verify.yml --ref v0.1.11',
    );
  });

  it('uses fast local verification only when remote dev-branch CI already passed for HEAD', () => {
    expect(planLocalVerificationMode('from-dev-branch', true, false)).toBe('fast');
    expect(planLocalVerificationMode('from-dev-branch', true, true)).toBe('full');
    expect(planLocalVerificationMode('from-dev-branch', false, false)).toBe('full');
    expect(planLocalVerificationMode('on-main', true, false)).toBe('full');
    expect(planLocalVerificationMode('on-main', false, false)).toBe('full');
  });
});
