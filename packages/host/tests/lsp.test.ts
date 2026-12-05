import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listLanguageServers, resolveLanguageServer } from '../src/host/lsp/registry.js';
import { LspService } from '../src/host/lsp/service.js';

let root: string;
let project: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-lsp-'));
  project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('lsp registry and service', () => {
  it('registers ten languages with project-bound digests and extension routing', () => {
    const servers = listLanguageServers(project);
    expect(servers).toHaveLength(10);
    expect(new Set(servers.map((server) => server.digest)).size).toBeGreaterThan(1);
    const other = listLanguageServers(path.join(root, 'other'));
    expect(other[0].digest).not.toBe(servers[0].digest);
    expect(resolveLanguageServer(path.join(project, 'a.ts'), project)?.languageId).toBe(
      'typescript',
    );
    expect(resolveLanguageServer(path.join(project, 'a.unknown'), project)).toBeUndefined();
  });

  it('skips unapproved, unsupported and out-of-project diagnostics without spawning', async () => {
    const service = new LspService({ homeDirectory: root, projectRoot: project });
    const ts = path.join(project, 'a.ts');
    fs.writeFileSync(ts, 'const a = 1;');
    expect(await service.diagnose(ts, 'const a = 1;')).toMatchObject({ skipped: 'not-approved' });
    expect(await service.diagnose(path.join(project, 'a.unknown'), 'x')).toMatchObject({
      skipped: 'unsupported',
    });
    expect(await service.diagnose(path.join(root, 'outside.ts'), 'x')).toMatchObject({
      skipped: 'outside-project',
    });
    const approved = service.approve('typescript');
    expect(approved.servers.find((server) => server.languageId === 'typescript')?.approved).toBe(
      true,
    );
  });

  it('trips the circuit breaker after three consecutive server failures', async () => {
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const fake = path.join(bin, 'clangd');
    const windows = process.platform === 'win32';
    if (windows) {
      fs.writeFileSync(`${fake}.js`, 'process.exit(1);\n');
      fs.writeFileSync(
        `${fake}.cmd`,
        '@ECHO off\r\nSET dp0=%~dp0\r\n"%_prog%" "%dp0%\\clangd.js" %*\r\n',
      );
    } else {
      fs.writeFileSync(fake, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    }
    const previous = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${previous ?? ''}`;
    try {
      // 这里验证子进程提前退出分类，沿用运行时超时，给全量并发测试留出调度余量。
      const service = new LspService({ homeDirectory: root, projectRoot: project });
      service.approve('c');
      const file = path.join(project, 'a.c');
      fs.writeFileSync(file, 'int main() { return 0; }');
      const launch = resolveLanguageServer(file, project)?.launch;
      if (windows) expect(launch?.args).toContain(fs.realpathSync.native(`${fake}.js`));
      else expect(launch?.executable).toBe(fs.realpathSync.native(fake));
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await service.diagnose(file, 'int main() { return 0; }');
        expect(result.diagnostics).toEqual([]);
        expect(result.skipped).toBe('server-exited');
      }
      const status = service.snapshot().servers.find((server) => server.languageId === 'c')!;
      expect(status.consecutiveFailures).toBe(3);
      expect(status.disabled).toBe(true);
      expect(await service.diagnose(file, 'int main() { return 0; }')).toMatchObject({
        skipped: 'circuit-open',
      });
    } finally {
      process.env.PATH = previous;
    }
  });
});
