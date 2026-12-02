import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PROJECT_INSTRUCTION_FILENAMES,
  defaultUserInstructionFiles,
  discoverNestedInstructions,
  extractNestedInstructionPaths,
  loadInstructions,
} from '../src/capabilities/instructions/index.js';

describe('AGENTS.md instruction loader', () => {
  const dirs: string[] = [];
  const temp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-instructions-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('loads user, root, then nested instructions in stable order', () => {
    const root = temp();
    const nested = path.join(root, 'src');
    fs.mkdirSync(nested);
    const user = path.join(root, 'user-AGENTS.md');
    fs.writeFileSync(user, 'user');
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'root');
    fs.writeFileSync(path.join(nested, 'AGENTS.md'), 'nested');
    expect(
      loadInstructions({ projectRoot: root, cwd: nested, userFile: user }).sources.map(
        (source) => source.content,
      ),
    ).toEqual(['user', 'root', 'nested']);
  });

  it('rejects oversized and symlinked instruction files without partial content', () => {
    const root = temp();
    const file = path.join(root, 'AGENTS.md');
    fs.writeFileSync(file, 'x'.repeat(32 * 1024 + 1));
    expect(() =>
      loadInstructions({ projectRoot: root, cwd: root, userFile: path.join(root, 'missing') }),
    ).toThrow(/AGENTS.md.*32 KiB/);
    fs.unlinkSync(file);
    // 无 symlink 权限的 Windows 机器上 symlinkSync 可能静默产出非链接条目，此时跳过该断言。
    let linked = false;
    try {
      fs.symlinkSync(path.join(root, 'target.md'), file);
      linked = fs.lstatSync(file).isSymbolicLink();
    } catch {
      linked = false;
    }
    if (!linked) return;
    expect(() =>
      loadInstructions({ projectRoot: root, cwd: root, userFile: path.join(root, 'missing') }),
    ).toThrow(/symbolic link/i);
  });

  it('rejects working directories outside the project root', () => {
    const root = temp();
    expect(() =>
      loadInstructions({
        projectRoot: root,
        cwd: os.tmpdir(),
        userFile: path.join(root, 'missing'),
      }),
    ).toThrow(/outside/i);
  });

  it('deduplicates when userFile and project AGENTS.md refer to the same file', () => {
    const root = temp();
    const agentsFile = path.join(root, 'AGENTS.md');
    fs.writeFileSync(agentsFile, 'shared-content');
    const result = loadInstructions({
      projectRoot: root,
      cwd: root,
      userFile: agentsFile,
    });
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]?.content).toBe('shared-content');
  });

  it('picks a single winner per directory in AGENTS.override.md -> AGENTS.md -> AGENT.md -> CLAUDE.md order', () => {
    expect(PROJECT_INSTRUCTION_FILENAMES).toEqual([
      'AGENTS.override.md',
      'AGENTS.md',
      'AGENT.md',
      'CLAUDE.md',
    ]);
    const root = temp();
    const pkgA = path.join(root, 'packages', 'a');
    const pkgB = path.join(root, 'packages', 'a', 'sub');
    fs.mkdirSync(pkgB, { recursive: true });

    // Root has both AGENTS.override.md and AGENTS.md -> override wins alone
    fs.writeFileSync(path.join(root, 'AGENTS.override.md'), 'root-override');
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'root-agents');
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'root-claude');

    // packages/ has AGENT.md and CLAUDE.md -> AGENT.md wins
    fs.writeFileSync(path.join(root, 'packages', 'AGENT.md'), 'packages-agent-singular');
    fs.writeFileSync(path.join(root, 'packages', 'CLAUDE.md'), 'packages-claude');

    // packages/a has AGENTS.md and CLAUDE.md -> AGENTS.md wins
    fs.writeFileSync(path.join(pkgA, 'AGENTS.md'), 'pkgA-agents');
    fs.writeFileSync(path.join(pkgA, 'CLAUDE.md'), 'pkgA-claude');

    // packages/a/sub has only CLAUDE.md -> CLAUDE.md fallback wins
    fs.writeFileSync(path.join(pkgB, 'CLAUDE.md'), 'pkgB-claude');

    const snapshot = loadInstructions({
      projectRoot: root,
      cwd: pkgB,
      userFile: path.join(root, 'missing'),
    });
    expect(snapshot.sources.map((s) => s.content)).toEqual([
      'root-override',
      'packages-agent-singular',
      'pkgA-agents',
      'pkgB-claude',
    ]);
  });

  it('resolves user global fallback chain (.kapibala/AGENTS.override.md -> .kapibala/AGENTS.md -> .agents/AGENTS.md)', () => {
    const home = temp();
    const root = temp();
    fs.mkdirSync(path.join(home, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(home, '.agents', 'AGENTS.md'), 'global-agents-std');

    const first = loadInstructions({
      projectRoot: root,
      cwd: root,
      userFiles: defaultUserInstructionFiles(home),
    });
    expect(first.sources.map((s) => s.content)).toEqual(['global-agents-std']);

    // Once ~/.kapibala/AGENTS.md is created, it supersedes ~/.agents/AGENTS.md without double-loading
    fs.mkdirSync(path.join(home, '.kapibala'), { recursive: true });
    fs.writeFileSync(path.join(home, '.kapibala', 'AGENTS.md'), 'global-kapibala-native');
    const second = loadInstructions({
      projectRoot: root,
      cwd: root,
      userFiles: defaultUserInstructionFiles(home),
    });
    expect(second.sources.map((s) => s.content)).toEqual(['global-kapibala-native']);
  });

  it('discovers nested subdirectory instructions on demand, skips covered/self-read dirs, and degrades gracefully on bad nested files', () => {
    const root = temp();
    const desktopSrc = path.join(root, 'packages', 'desktop', 'src');
    const badPkg = path.join(root, 'packages', 'broken');
    fs.mkdirSync(desktopSrc, { recursive: true });
    fs.mkdirSync(badPkg, { recursive: true });

    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'root-rule');
    fs.writeFileSync(path.join(root, 'packages', 'AGENTS.md'), 'packages-rule');
    fs.writeFileSync(path.join(root, 'packages', 'desktop', 'AGENTS.md'), 'desktop-rule');
    fs.writeFileSync(path.join(desktopSrc, 'App.tsx'), 'export const App = () => null;');
    fs.writeFileSync(path.join(badPkg, 'AGENTS.md'), 'x'.repeat(32 * 1024 + 10));
    fs.writeFileSync(path.join(badPkg, 'index.ts'), 'export {};');

    const covered = new Set<string>([fs.realpathSync.native(root)]);
    const first = discoverNestedInstructions({
      projectRoot: root,
      workspaceRoot: root,
      targetPaths: [path.join(desktopSrc, 'App.tsx')],
      coveredDirectories: covered,
      currentTotalBytes: 9,
    });
    expect(first.loaded.map((item) => ({ rel: item.relativePath, content: item.content }))).toEqual(
      [
        { rel: 'packages/AGENTS.md', content: 'packages-rule' },
        { rel: 'packages/desktop/AGENTS.md', content: 'desktop-rule' },
      ],
    );
    expect(first.skipped).toEqual([]);

    // Subsequent read in same subtree produces zero duplicates
    const second = discoverNestedInstructions({
      projectRoot: root,
      workspaceRoot: root,
      targetPaths: [path.join(desktopSrc, 'App.tsx')],
      coveredDirectories: covered,
      currentTotalBytes: first.nextTotalBytes,
    });
    expect(second.loaded).toEqual([]);

    // Oversized nested file is reported in skipped without throwing
    const broken = discoverNestedInstructions({
      projectRoot: root,
      workspaceRoot: root,
      targetPaths: [path.join(badPkg, 'index.ts')],
      coveredDirectories: covered,
      currentTotalBytes: first.nextTotalBytes,
    });
    expect(broken.loaded).toEqual([]);
    expect(broken.skipped).toEqual([expect.objectContaining({ reason: 'file_too_large' })]);

    // Self-read of a nested AGENTS.md marks directory covered without duplicating content
    const hostDir = path.join(root, 'packages', 'host');
    fs.mkdirSync(hostDir, { recursive: true });
    const hostAgents = path.join(hostDir, 'AGENTS.md');
    fs.writeFileSync(hostAgents, 'host-rule');
    const selfRead = discoverNestedInstructions({
      projectRoot: root,
      workspaceRoot: root,
      targetPaths: [hostAgents],
      selfReadPaths: [hostAgents],
      coveredDirectories: covered,
      currentTotalBytes: first.nextTotalBytes,
    });
    expect(selfRead.loaded).toEqual([]);
    expect(
      extractNestedInstructionPaths(
        '<nested-instructions path="packages/desktop/AGENTS.md">\ndesktop-rule\n</nested-instructions>',
      ),
    ).toEqual(['packages/desktop/AGENTS.md']);
  });
});
