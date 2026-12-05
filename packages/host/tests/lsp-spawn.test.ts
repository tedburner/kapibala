import type { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { collectDiagnostics, terminateProcessTree } from '../src/host/lsp/client.js';
import { toFileUri } from '../src/host/lsp/registry.js';

describe('lsp windows spawn hardening', () => {
  it('encodes URI delimiters in source file names', () => {
    expect(toFileUri(path.resolve('docs #2.ts'))).toMatch(/docs%20%232\.ts$/u);
  });

  it('uses taskkill tree termination on win32 and plain kill elsewhere', () => {
    const runTaskkill = vi.fn(() => ({
      error: undefined,
      status: 0,
    })) as unknown as typeof spawnSync;
    const winChild = { pid: 4321, kill: vi.fn() };
    terminateProcessTree(winChild as never, 'win32', runTaskkill);
    expect(runTaskkill).toHaveBeenCalledWith(
      'taskkill',
      ['/pid', '4321', '/t', '/f'],
      expect.objectContaining({ stdio: 'ignore', timeout: 2000 }),
    );
    expect(winChild.kill).not.toHaveBeenCalled();

    const posixTaskkill = vi.fn();
    const posixChild = { pid: 4321, kill: vi.fn() };
    terminateProcessTree(posixChild as never, 'darwin', posixTaskkill as never);
    expect(posixTaskkill).not.toHaveBeenCalled();
    expect(posixChild.kill).toHaveBeenCalledTimes(1);
  });

  it('falls back to plain kill when taskkill returns a failure status', () => {
    const runTaskkill = vi.fn(() => ({ status: 1 })) as unknown as typeof spawnSync;
    const child = { pid: 9, kill: vi.fn() };
    terminateProcessTree(child as never, 'win32', runTaskkill);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('falls back to plain kill when taskkill cannot start', () => {
    const runTaskkill = vi.fn(() => {
      throw new Error('ENOENT');
    }) as unknown as typeof spawnSync;
    const child = { pid: 9, kill: vi.fn() };
    terminateProcessTree(child as never, 'win32', runTaskkill);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });
});

it('detects a closed diagnostic stream even while the server process stays alive', async () => {
  const root = process.cwd();
  await expect(
    collectDiagnostics({
      binary: process.execPath,
      args: ['-e', "require('node:fs').closeSync(1); setTimeout(() => {}, 30_000);"],
      projectRoot: root,
      filePath: path.join(root, 'fixture.ts'),
      languageId: 'typescript',
      content: 'const value = 1;',
      timeoutMs: 2500,
    }),
  ).rejects.toThrow('LSP server exited before publishing diagnostics');
});
