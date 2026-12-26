import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  type Manifest,
  createReleaseNotes,
  isPropagationLag,
  nextVersion,
  planPublication,
  readRegistry,
  readServedVersion,
  readWorkspaceVersion,
  validateNpmVersion,
  validateRelease,
  validateReleaseNotes,
  versionManifestFiles,
} from '../release.js';

const manifests: Manifest[] = [
  { name: 'kapibala-monorepo', version: '0.0.4' },
  { name: '@kiturone/kapibala', version: '0.0.4' },
  {
    name: '@kiturone/kapibala-mcp',
    version: '0.0.4',
    dependencies: { '@kiturone/kapibala': 'workspace:*' },
  },
  {
    name: '@kiturone/kapibala-cli',
    version: '0.0.4',
    dependencies: {
      '@kiturone/kapibala': 'workspace:*',
      '@kiturone/kapibala-mcp': 'workspace:*',
    },
  },
  // 私有宿主层包：版本随全仓同步，但不进入 npm 发布集。
  { name: '@kiturone/kapibala-host', version: '0.0.4' },
];
const expected = { name: '@kiturone/kapibala', version: '0.0.4', integrity: 'sha512-test' };
const existing = {
  name: expected.name,
  version: expected.version,
  dist: { integrity: expected.integrity },
};

describe('release validation', () => {
  it('rejects scaffold placeholders before a release is tagged or published', () => {
    expect(() => validateReleaseNotes('# Kapibala v0.0.4：<发布主题，发布前替换>')).toThrow(/占位/);
    expect(() => validateReleaseNotes('本版交付 <发布前补全：一段话概述>')).toThrow(/占位/);
    expect(() => validateReleaseNotes('已于 <发布日期> 发布')).toThrow(/占位/);
    expect(() => validateReleaseNotes('<!-- 交付要点：能力、边界、已知限制，逐条列出 -->')).toThrow(
      /占位/,
    );
    expect(() =>
      validateReleaseNotes('<!-- 发布前请补全双语条目并删除本注释及无变更的空小节 -->'),
    ).toThrow(/占位/);
    expect(() =>
      validateReleaseNotes('- **<scope>** <User-facing addition in one sentence>'),
    ).toThrow(/占位/);
    expect(() => validateReleaseNotes('- **<模块>** <一句话说明面向用户的新增能力>')).toThrow(
      /占位/,
    );
    expect(() =>
      validateReleaseNotes(
        '**Full Changelog**: https://github.com/tedburner/kapibala/compare/<上一版本标签>...v0.1.7',
      ),
    ).toThrow(/占位/);
    expect(() => validateReleaseNotes('# Kapibala v0.1.15 发布说明（草案）')).toThrow(/草案/);
    expect(() => validateReleaseNotes('# Kapibala v0.0.4\n\n修复历史会话恢复问题。')).toThrow(
      /双语/,
    );
    expect(() =>
      validateReleaseNotes('## 简体中文\n\n修复问题。\n\n## English\n\nFixed an issue.'),
    ).toThrow(/之前/);
    expect(() => validateReleaseNotes('## English\n\n---\n\n## 简体中文\n\n修复问题。')).toThrow(
      /不能为空/,
    );
    expect(() =>
      validateReleaseNotes(
        '## English\n\n### ✨ Fixed\n- **core** Fix session recovery.\n\n---\n\n## 简体中文\n\n### 🐛 修复\n- **core** 修复历史会话恢复问题。',
      ),
    ).not.toThrow();
  });
  it('requires an npm version with trusted-publishing support', () => {
    for (const version of ['11.5.1', '11.15.0', '12.0.2']) {
      expect(() => validateNpmVersion(version)).not.toThrow();
    }
    for (const version of ['10.9.0', '11.4.9', '11.5.0', 'unknown']) {
      expect(() => validateNpmVersion(version)).toThrow(/npm/i);
    }
  });
  it('requires one version across the tag, manifests and CLI display', () => {
    expect(validateRelease('v0.0.4', manifests, '0.0.4')).toBe('0.0.4');
    expect(() => validateRelease('v0.0.5', manifests, '0.0.4')).toThrow(/version/i);
    expect(() => validateRelease('v0.0.4', manifests, '0.0.3')).toThrow(/version/i);
    expect(() =>
      validateRelease(
        'v0.0.4',
        [
          manifests[0],
          { ...manifests[1], version: '0.0.3' },
          manifests[2],
          manifests[3],
          manifests[4],
        ],
        '0.0.4',
      ),
    ).toThrow(/version/i);
    expect(() =>
      validateRelease(
        'v0.0.4',
        [
          manifests[0],
          manifests[1],
          { ...manifests[2], version: '0.0.3' },
          manifests[3],
          manifests[4],
        ],
        '0.0.4',
      ),
    ).toThrow(/version/i);
    expect(() =>
      validateRelease('v0.0.4', [manifests[0], manifests[1], manifests[3]], '0.0.4'),
    ).toThrow(/match/i);
    expect(() =>
      validateRelease(
        'v0.0.4',
        [
          manifests[0],
          manifests[1],
          { name: '@kiturone/wrong-pkg', version: '0.0.4' },
          manifests[3],
          manifests[4],
        ],
        '0.0.4',
      ),
    ).toThrow(/Unexpected release package names/i);
    expect(() =>
      validateRelease(
        'v0.0.4',
        [
          manifests[0],
          manifests[1],
          manifests[2],
          manifests[3],
          { name: '@kiturone/wrong-host', version: '0.0.4' },
        ],
        '0.0.4',
      ),
    ).toThrow(/Unexpected host package name/i);
  });

  it('accepts stable versions with multiple-digit minor and patch components', () => {
    for (const version of ['0.0.10', '0.10.0', '12.34.56']) {
      const matching = manifests.map((manifest) => ({ ...manifest, version }));
      expect(validateRelease(`v${version}`, matching, version)).toBe(version);
    }
  });

  it('rejects malformed, prerelease and leading-zero tags', () => {
    for (const tag of [
      'main',
      'v0.00.10',
      'v0.10.00',
      'v0.0.4-beta.1',
      'v00.0.4',
      'v0.0.4\n',
      'v0.0.4\ninjected',
    ]) {
      expect(() => validateRelease(tag, manifests, '0.0.4')).toThrow(/tag/i);
    }
  });

  it('carries every 20 steps across patch and minor (0.1.19 -> 0.1.20 -> 0.2.0, 0.20.20 -> 1.0.0)', () => {
    expect(nextVersion('0.0.3')).toBe('0.0.4');
    expect(nextVersion('0.0.9')).toBe('0.0.10');
    expect(nextVersion('0.0.10')).toBe('0.0.11');
    expect(nextVersion('0.1.19')).toBe('0.1.20');
    expect(nextVersion('0.1.20')).toBe('0.2.0');
    expect(nextVersion('0.19.20')).toBe('0.20.0');
    expect(nextVersion('0.20.19')).toBe('0.20.20');
    expect(nextVersion('0.20.20')).toBe('1.0.0');
    expect(nextVersion('1.20.20')).toBe('2.0.0');
    expect(() => nextVersion('0.00.10')).toThrow(/version/i);
    expect(() => nextVersion('0.0.10\n')).toThrow(/version/i);
    expect(() => nextVersion('v0.0.3')).toThrow(/version/i);
  });

  it('treats only registry propagation lag as a retryable smoke failure', () => {
    expect(
      isPropagationLag(
        'npm failed: npm error code ETARGET\nnpm error notarget No matching version found for @kiturone/kapibala-cli@0.0.4.',
      ),
    ).toBe(true);
    expect(isPropagationLag('npm failed: 1')).toBe(false);
    expect(isPropagationLag('npm failed: npm error code ECONNREFUSED')).toBe(false);
    expect(isPropagationLag('npm failed: npm error code E404 - Not found')).toBe(false);
  });

  it('prepares a new publication and skips only an identical existing version', () => {
    expect(planPublication(expected, { 'dist-tags': { latest: '0.0.3' }, versions: {} })).toBe(
      'publish',
    );
    expect(
      planPublication(expected, {
        'dist-tags': { latest: '0.0.4' },
        versions: { '0.0.4': existing },
      }),
    ).toBe('skip');
    expect(() =>
      planPublication(expected, {
        'dist-tags': { latest: '0.0.4' },
        versions: { '0.0.4': { ...existing, dist: { integrity: 'different' } } },
      }),
    ).toThrow(/integrity/i);
  });

  it('refuses to downgrade latest or silently repair an inconsistent existing tag', () => {
    expect(() =>
      planPublication(expected, { 'dist-tags': { latest: '0.0.5' }, versions: {} }),
    ).toThrow(/newer/i);
    expect(() =>
      planPublication(expected, {
        'dist-tags': { latest: '0.0.3' },
        versions: { '0.0.4': existing },
      }),
    ).toThrow(/latest/i);
  });

  it('compares multi-digit registry versions without losing integer precision', () => {
    const candidate = { ...expected, version: '0.0.9007199254740992' };
    expect(() =>
      planPublication(candidate, {
        'dist-tags': { latest: '0.0.9007199254740993' },
        versions: {},
      }),
    ).toThrow(/newer/i);
    expect(
      planPublication(
        { ...candidate, version: '0.0.9007199254740993' },
        { 'dist-tags': { latest: candidate.version }, versions: {} },
      ),
    ).toBe('publish');
  });

  it('publishes past bootstrap placeholder latest tags instead of aborting', () => {
    expect(
      planPublication(expected, { 'dist-tags': { latest: '0.0.0-placeholder.0' }, versions: {} }),
    ).toBe('publish');
    expect(
      planPublication(expected, { 'dist-tags': { latest: '0.0.3-beta.1' }, versions: {} }),
    ).toBe('publish');
    expect(() =>
      planPublication(expected, { 'dist-tags': { latest: '0.0.4-beta.1' }, versions: {} }),
    ).toThrow(/newer/i);
    expect(() =>
      planPublication(expected, { 'dist-tags': { latest: 'garbage~1' }, versions: {} }),
    ).toThrow(/Unexpected/i);
  });

  it('converts release-note relative links and HTML image sources to the pinned source tag', () => {
    expect(
      createReleaseNotes(
        '<img src="../../assets/icon.png" alt="Kapibala Logo" width="96" height="96" />\n<img src="https://example.com/badge.svg" />\n[Migration](../migration/v0.0.4.md) [Web](https://example.com)',
        'v0.0.4',
      ),
    ).toBe(
      '<img src="https://raw.githubusercontent.com/tedburner/kapibala/v0.0.4/assets/icon.png" alt="Kapibala Logo" width="96" height="96" />\n<img src="https://example.com/badge.svg" />\n[Migration](https://github.com/tedburner/kapibala/blob/v0.0.4/docs/migration/v0.0.4.md) [Web](https://example.com)',
    );
  });

  it('verifies all 6 canonical version sources and fails when any is missing or inconsistent', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kapibala-release-'));
    try {
      const manifests = [
        'package.json',
        'packages/core/package.json',
        'packages/mcp/package.json',
        'packages/cli/package.json',
        'packages/host/package.json',
      ];
      for (const file of manifests) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), '{"version":"0.0.6"}\n');
      }
      fs.mkdirSync(path.join(root, 'packages/cli/src'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/cli/src/version.ts'),
        "export const CLI_VERSION = '0.0.6';\n",
      );

      // 5 处全一致时成功返回
      expect(readWorkspaceVersion(root)).toBe('0.0.6');

      // 改变任意一处（例如 packages/mcp/package.json），必须报错
      fs.writeFileSync(path.join(root, 'packages/mcp/package.json'), '{"version":"0.0.5"}\n');
      expect(() => readWorkspaceVersion(root)).toThrow(/inconsistent/i);

      // 恢复后改变 CLI_VERSION，必须报错
      fs.writeFileSync(path.join(root, 'packages/mcp/package.json'), '{"version":"0.0.6"}\n');
      fs.writeFileSync(
        path.join(root, 'packages/cli/src/version.ts'),
        "export const CLI_VERSION = '0.0.5';\n",
      );
      expect(() => readWorkspaceVersion(root)).toThrow(/inconsistent/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('public registry lookup', () => {
  it('treats only HTTP 404 as an absent package', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response('', { status: 404 }));
    expect(await readRegistry(expected.name, fetcher)).toEqual({ versions: {} });
    fetcher.mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(readRegistry(expected.name, fetcher)).rejects.toThrow(/503/);
  });

  it('reports exactly what the install-only abbreviated packument serves', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ 'dist-tags': { latest: '0.0.3' }, versions: { '0.0.3': {} } }),
          { headers: { 'cache-control': 'public, max-age=300', age: '291' } },
        ),
      );
    const served = await readServedVersion(expected.name, fetcher);
    expect(served).toContain('latest=0.0.3');
    expect(served).toContain('age=291');
    expect(served).toContain('max-age=300');
    // 探测必须与 npm CLI 同形：不带缓存穿透查询串，否则读到的是自己的回源结果而非边缘供给内容。
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      `https://registry.npmjs.org/${encodeURIComponent(expected.name)}`,
    );
    fetcher.mockRejectedValue(new Error('tls timeout'));
    expect(await readServedVersion(expected.name, fetcher)).toContain('probe failed');
  });

  it('rejects malformed metadata and propagates transport failures before publishing', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ error: 'bad metadata' })));
    await expect(readRegistry(expected.name, fetcher)).rejects.toThrow(/metadata/i);
    fetcher.mockRejectedValue(new Error('connection reset'));
    await expect(readRegistry(expected.name, fetcher)).rejects.toThrow(/connection reset/);
  });
});
it('工作区版本检查包含协议与桌面清单，且覆盖仓库内所有 packages/* 包', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-release-desktop-'));
  try {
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
      fs.writeFileSync(
        path.join(root, file),
        JSON.stringify({ version: file.includes('desktop') ? '0.0.9' : '0.0.10' }),
      );
    }
    fs.mkdirSync(path.join(root, 'packages/cli/src'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'packages/cli/src/version.ts'),
      "export const CLI_VERSION = '0.0.10';",
    );
    expect(() => readWorkspaceVersion(root)).toThrow(/inconsistent/i);

    fs.writeFileSync(
      path.join(root, 'packages/desktop/package.json'),
      JSON.stringify({ version: '0.0.10' }),
    );
    fs.writeFileSync(
      path.join(root, 'packages/protocol/package.json'),
      JSON.stringify({ version: '0.0.0' }),
    );
    expect(() => readWorkspaceVersion(root)).toThrow(/inconsistent/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // 防止未来在 packages/ 下新增工作区包却漏进 versionManifestFiles，导致桌面打包报 WORKSPACE_VERSION_MISMATCH。
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const tracked = new Set(versionManifestFiles(repoRoot));
  expect(tracked.has('apps/mobile/package.json')).toBe(true);
  const actualPackages = fs
    .readdirSync(path.join(repoRoot, 'packages'), { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        fs.existsSync(path.join(repoRoot, 'packages', entry.name, 'package.json')),
    )
    .map((entry) => `packages/${entry.name}/package.json`);
  for (const manifest of actualPackages) {
    expect(tracked.has(manifest)).toBe(true);
  }
  const currentVersion = readWorkspaceVersion(repoRoot);
  expect(currentVersion).toMatch(/^\d+\.\d+\.\d+$/);
  // validateRelease 必须与 versionManifestFiles 同步演进，直接校验真实仓库的全部清单。
  const realManifests = versionManifestFiles(repoRoot).map(
    (file) => JSON.parse(fs.readFileSync(path.join(repoRoot, file), 'utf8')) as Manifest,
  );
  expect(validateRelease(`v${currentVersion}`, realManifests, currentVersion)).toBe(currentVersion);
});

describe('原生 Node 直接执行', () => {
  it('release.ts 不经 tsx 也能被原生 Node 加载并完成 check（发布工作流的调用方式）', () => {
    // 发布工作流用原生 Node 直接执行 scripts/release.ts（依赖内置类型擦除），不会把 `.js` 说明符映射回 `.ts`；
    // vitest 与 tsx 都会做这种映射，所以只有真实起一个 Node 进程才能守住这条路径。
    // 不支持类型擦除的 Node（最低运行时矩阵的 Node 20）无法直接加载 `.ts`，该环境下不存在这条调用路径，跳过。
    if (!process.features.typescript) return;
    const root = path.resolve(import.meta.dirname, '../..');
    const version = readWorkspaceVersion(root);
    const releaseModuleUrl = pathToFileURL(path.join(root, 'scripts', 'release.ts')).href;
    // 通过原生 Node ESM 导入并调用 readWorkspaceVersion：完整验证静态 import 解析与类型擦除，
    // 且不耦合运行器预装 npm 版本（npm >= 11.5.1 仅在发布工作流的 Node 24 环境中保证）。
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { readWorkspaceVersion } from ${JSON.stringify(releaseModuleUrl)}; console.log(readWorkspaceVersion(${JSON.stringify(root)}));`,
      ],
      { cwd: root, encoding: 'utf8', timeout: 60_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toMatch(
      /ERR_MODULE_NOT_FOUND|Cannot find module|ERR_UNKNOWN_FILE_EXTENSION|SyntaxError/,
    );
    expect(result.stdout.trim()).toBe(version);
  });
});
