import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  REMOTE_SKILL_LIMITS,
  installRemoteSkill,
  parseTarArchive,
  resolveRemoteSkillSource,
  uninstallLocalSkill,
} from '../src/host/resource/skill-remote-install.js';

/** 构造最小 USTAR 归档；只用于测试解析器，不涉及真实网络。 */
function buildTar(
  entries: Array<{ path: string; content?: string; type?: '0' | '2' | '5'; link?: string }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content ?? '', 'utf8');
    const header = Buffer.alloc(512);
    header.write(entry.path, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    header.write(entry.type ?? '0', 156, 1, 'ascii');
    if (entry.link) header.write(entry.link, 157, 100, 'utf8');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header, content);
    const remainder = content.length % 512;
    if (remainder) blocks.push(Buffer.alloc(512 - remainder));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

describe('remote skill archive safety', () => {
  it('resolves github sources to codeload and rejects non-allowlisted hosts', () => {
    expect(resolveRemoteSkillSource('github:acme/skills@main/release')).toEqual({
      kind: 'github',
      url: 'https://codeload.github.com/acme/skills/tar.gz/main',
      locator: 'github:acme/skills@main/release',
      ref: 'main',
      subpath: 'release',
    });
    expect(resolveRemoteSkillSource('github:acme/skills@main')).not.toHaveProperty('subpath');
    expect(() => resolveRemoteSkillSource('github:acme/skills@main/../release')).toThrow(
      /子路径不合法/,
    );
    expect(() => resolveRemoteSkillSource('https://evil.example/skills.tar.gz')).toThrow(
      /codeload\.github\.com/,
    );
  });

  it('parses regular files and rejects traversal or links', () => {
    const archive = buildTar([
      { path: 'repo-main/skills/release/SKILL.md', content: '# skill' },
      { path: 'repo-main/skills/release/notes.md', content: 'notes' },
    ]);
    const entries = parseTarArchive(archive);
    expect(entries.map((entry) => entry.path)).toEqual([
      'repo-main/skills/release/SKILL.md',
      'repo-main/skills/release/notes.md',
    ]);
    expect(() => parseTarArchive(buildTar([{ path: '../escape.md', content: 'x' }]))).toThrow(
      /不安全归档路径/,
    );
    expect(() =>
      parseTarArchive(buildTar([{ path: 'repo/link', type: '2', link: '/etc/passwd' }])),
    ).toThrow(/链接/);
  });

  it('accepts directory entries with trailing slashes from real github archives', () => {
    const archive = buildTar([
      { path: 'repo-main/', type: '5' },
      { path: 'repo-main/skills/', type: '5' },
      { path: 'repo-main/skills/release/', type: '5' },
      { path: 'repo-main/skills/release/SKILL.md', content: '# skill' },
    ]);
    const entries = parseTarArchive(archive);
    expect(
      entries.filter((entry) => entry.type === 'directory').map((entry) => entry.path),
    ).toEqual(['repo-main', 'repo-main/skills', 'repo-main/skills/release']);
    expect(entries.some((entry) => entry.path.endsWith('/SKILL.md'))).toBe(true);
    expect(() => parseTarArchive(buildTar([{ path: '/', type: '5' }]))).toThrow(/不安全归档路径/);
  });

  it('caps archive scanning budgets', () => {
    expect(REMOTE_SKILL_LIMITS.extractFileBytes).toBe(512 * 1024);
    expect(REMOTE_SKILL_LIMITS.archiveEntries).toBe(10_000);
  });
});

describe('remote skill extraction from large archives', () => {
  function response(body: Buffer) {
    return {
      url: 'https://codeload.github.com/acme/skills/tar.gz/HEAD',
      status: 200,
      headers: {},
      body,
    };
  }

  it('installs only the requested skill when the repository has hundreds of unrelated entries', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-skill-remote-'));
    try {
      const unrelated = Array.from({ length: 320 }, (_, index) => ({
        path: `repo-main/unrelated/file-${index}.txt`,
        content: 'x',
      }));
      const archive = zlib.gzipSync(
        buildTar([
          { path: 'repo-main/', type: '5' },
          { path: 'repo-main/skills/', type: '5' },
          { path: 'repo-main/skills/release/', type: '5' },
          ...unrelated,
          {
            path: 'repo-main/skills/release/SKILL.md',
            content: '---\nname: release\ndescription: Release helper\n---\nBody',
          },
          { path: 'repo-main/skills/release/checklist.md', content: 'check' },
          { path: 'repo-main/skills/release/scripts/run.sh', content: 'echo ok' },
        ]),
      );
      const result = await installRemoteSkill({
        homeDir: root,
        projectRoot: path.join(root, 'project'),
        projectTrusted: true,
        scope: 'global',
        source: 'github:acme/skills',
        skill: 'release',
        download: async () => response(archive),
      });

      expect(result.status).toBe('installed');
      expect(result.fileCount).toBe(3);
      expect(fs.readFileSync(path.join(result.targetPath, 'SKILL.md'), 'utf8')).toContain(
        'Release helper',
      );
      expect(fs.existsSync(path.join(result.targetPath, 'scripts/run.sh'))).toBe(true);
      expect(fs.existsSync(path.join(result.targetPath, '.imported-from.json'))).toBe(true);
      expect(fs.existsSync(path.join(result.targetPath, 'unrelated'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('selects the declared github subpath even when an unrelated skill is invalid', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-skill-subpath-'));
    try {
      const archive = zlib.gzipSync(
        buildTar([
          { path: 'repo-main/', type: '5' },
          { path: 'repo-main/skills/release/', type: '5' },
          { path: 'repo-main/skills/lint/', type: '5' },
          {
            path: 'repo-main/skills/release/SKILL.md',
            content: '---\nname: release\ndescription: Release helper\n---\nBody',
          },
          {
            path: 'repo-main/skills/lint/SKILL.md',
            content: '# Incomplete lint draft',
          },
        ]),
      );
      const result = await installRemoteSkill({
        homeDir: root,
        projectRoot: path.join(root, 'project'),
        projectTrusted: true,
        scope: 'global',
        source: 'github:acme/skills@main/skills/release',
        download: async () => response(archive),
      });
      expect(result.status).toBe('installed');
      expect(result.skillName).toBe('release');
      expect(result.provenance.source.subpath).toBe('skills/release');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves a same-name manually managed skill when remote provenance is absent', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-skill-manual-'));
    try {
      const skill = path.join(homeDir, '.kapibala', 'skills', 'review', 'SKILL.md');
      fs.mkdirSync(path.dirname(skill), { recursive: true });
      fs.writeFileSync(skill, '# Local notes');
      await expect(
        uninstallLocalSkill({
          homeDir,
          projectRoot: homeDir,
          projectTrusted: true,
          scope: 'global',
          name: 'review',
        }),
      ).rejects.toThrow(/不是远程安装/u);
      expect(fs.readFileSync(skill, 'utf8')).toBe('# Local notes');
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('reuses a completed install when the same skill is installed concurrently', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-skill-repeat-'));
    try {
      const archive = zlib.gzipSync(
        buildTar([
          {
            path: 'repo-main/release/SKILL.md',
            content: '---\nname: release\ndescription: Release helper\n---\nBody',
          },
        ]),
      );
      const options = {
        homeDir: root,
        projectRoot: root,
        projectTrusted: true,
        scope: 'global' as const,
        source: 'github:acme/skills',
        download: async () => response(archive),
      };
      const results = await Promise.all([installRemoteSkill(options), installRemoteSkill(options)]);
      expect(results.map((result) => result.status).sort()).toEqual(['installed', 'unchanged']);
      expect(await uninstallLocalSkill({ ...options, name: 'release' })).toMatchObject({
        removed: true,
      });
      expect(await uninstallLocalSkill({ ...options, name: 'release' })).toMatchObject({
        removed: false,
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts a single skill at the root of an archive', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-skill-at-root-'));
    try {
      const archive = zlib.gzipSync(
        buildTar([
          {
            path: 'SKILL.md',
            content: '---\nname: release\ndescription: Release helper\n---\nBody',
          },
        ]),
      );
      const result = await installRemoteSkill({
        homeDir: root,
        projectRoot: root,
        projectTrusted: true,
        scope: 'global',
        source: 'https://codeload.github.com/acme/release/tar.gz/HEAD',
        download: async () => response(archive),
      });
      expect(result).toMatchObject({ status: 'installed', skillName: 'release' });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a gzip bomb before parsing any archive entry', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-skill-bomb-'));
    try {
      const bomb = zlib.gzipSync(Buffer.alloc(REMOTE_SKILL_LIMITS.archiveBytes + 1024));
      await expect(
        installRemoteSkill({
          homeDir: root,
          projectRoot: path.join(root, 'project'),
          projectTrusted: true,
          scope: 'global',
          source: 'github:acme/skills',
          download: async () => response(bomb),
        }),
      ).rejects.toThrow(/解压失败或超过/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
