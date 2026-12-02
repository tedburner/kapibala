import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  inspectFileWriteTargets,
  isEscapeClassPath,
  normalizeWorkspacePathIdentity,
} from '../src/capabilities/security/escape-paths.js';
import { executeAtomicEditTransaction } from '../src/capabilities/tools/builtin/atomic-edit.js';
import { pinnedNodeFetch } from '../src/capabilities/tools/builtin/web-fetch.js';
import {
  ChildProcessRegistry,
  formatCurrencyLedger,
  matchPermissionRuleResource,
} from '../src/index.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.1.7 pre-release Core regression fixes', () => {
  it('preserves distinct POSIX file identities while keeping escape-class lexical folding', () => {
    expect(normalizeWorkspacePathIdentity('docs/note:alt', 'darwin')).toBe('docs/note:alt');
    expect(normalizeWorkspacePathIdentity('docs/note.', 'linux')).toBe('docs/note.');
    expect(normalizeWorkspacePathIdentity('docs/note ', 'linux')).toBe('docs/note ');
    expect(normalizeWorkspacePathIdentity('docs/note::$DATA', 'win32')).toBe('docs/note');
    expect(isEscapeClassPath('.npmrc.')).toBe(true);
    expect(isEscapeClassPath('.npmrc::$DATA')).toBe(true);

    if (process.platform !== 'win32') {
      const root = makeTempDir('kpbl-posix-id-');
      const a = inspectFileWriteTargets('write_file', { path: 'src/foo' }, root);
      const b = inspectFileWriteTargets('write_file', { path: 'src/foo ' }, root);
      const c = inspectFileWriteTargets('write_file', { path: 'src/foo.' }, root);
      expect(a.impactedPaths).toEqual(['src/foo']);
      expect(b.impactedPaths).toEqual(['src/foo ']);
      expect(c.impactedPaths).toEqual(['src/foo.']);
      expect(matchPermissionRuleResource('write_file', 'src/foo', { path: 'src/foo ' })).toBe(
        false,
      );
      expect(matchPermissionRuleResource('write_file', 'src/foo', { path: 'src/foo.' })).toBe(
        false,
      );
      expect(matchPermissionRuleResource('write_file', 'src/foo', { path: 'src/foo:bar' })).toBe(
        false,
      );
    }
  });

  it('handles HTTP 205 Reset Content in web_fetch without crashing the host', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(205, { 'content-type': 'text/plain' });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const response = await pinnedNodeFetch(
        new URL(`http://127.0.0.1:${port}/reset`),
        '127.0.0.1',
        {},
        new AbortController().signal,
      );
      expect(response.status).toBe(205);
      expect(await response.text()).toBe('');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reaps surviving descendant processes on destroyAll even after direct child exited', async () => {
    if (process.platform === 'win32') return;
    const logDir = makeTempDir('kpbl-proc-reap-');
    const pidFile = path.join(logDir, 'grandchild.pid');
    const registry = new ChildProcessRegistry({ logDir });

    const handle = registry.spawn({
      command: 'spawn grandchild and exit',
      cwd: logDir,
      executable: '/bin/sh',
      args: ['-c', `sleep 30 >/dev/null 2>&1 & echo $! > "${pidFile}"; exit 0`],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    });

    // Wait for direct child to exit and pidFile to be written
    await new Promise<void>((resolve) => {
      registry.onExit(handle.handleId, () => resolve());
    });
    expect(registry.get(handle.handleId)?.status).toBe('exited');

    const deadline = Date.now() + 2000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);

    // Grandchild should still be alive before destroyAll
    expect(() => process.kill(grandchildPid, 0)).not.toThrow();

    await registry.destroyAll();

    // After destroyAll, grandchild must be gone (ESRCH or zombie)
    const ps = spawnSync('ps', ['-p', String(grandchildPid), '-o', 'stat='], {
      encoding: 'utf8',
    });
    const stat = ps.stdout.trim();
    expect(ps.status !== 0 || stat === '' || stat.startsWith('Z')).toBe(true);
  });

  it('preserves executable mode on cross-path rename and reports delete after move+delete', () => {
    const root = makeTempDir('kpbl-atomic-fix-');
    const scriptPath = path.join(root, 'run.sh');
    fs.writeFileSync(scriptPath, '#!/bin/sh\necho hi\n', 'utf8');
    if (process.platform !== 'win32') {
      fs.chmodSync(scriptPath, 0o755);
    }

    executeAtomicEditTransaction(
      [
        {
          kind: 'update',
          path: 'run.sh',
          moveToPath: 'scripts/run.sh',
          transform: (body) => body.replace('hi', 'hello'),
        },
      ],
      { rootDir: root, workspaceRoot: root },
    );
    const movedPath = path.join(root, 'scripts/run.sh');
    expect(fs.existsSync(movedPath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(movedPath).mode & 0o777).toBe(0o755);
    }

    // Move then delete in the same transaction must report D scripts/run.sh, not zero changes
    const moveThenDelete = executeAtomicEditTransaction(
      [
        {
          kind: 'update',
          path: 'scripts/run.sh',
          moveToPath: 'scripts/tmp.sh',
          transform: (body) => body,
        },
        {
          kind: 'delete',
          path: 'scripts/tmp.sh',
        },
      ],
      { rootDir: root, workspaceRoot: root },
    );
    expect(fs.existsSync(movedPath)).toBe(false);
    expect(fs.existsSync(path.join(root, 'scripts/tmp.sh'))).toBe(false);
    expect(moveThenDelete.content).toContain('D scripts/run.sh');
    expect(moveThenDelete.facts.files).toEqual([
      expect.objectContaining({ path: 'scripts/run.sh', operation: 'delete' }),
    ]);
  });

  it('annotates partial currency ledger when costAvailable is false', () => {
    expect(formatCurrencyLedger({ USD: 0.08 }, true)).toBe('$0.08');
    expect(formatCurrencyLedger({ USD: 0.08 }, false)).toBe('$0.08 + 未配置单价');
    expect(formatCurrencyLedger(undefined, false)).toBe('未配置单价');
  });
});
