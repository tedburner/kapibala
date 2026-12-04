import type { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { shouldUseShellForBinary, terminateProcessTree } from '../src/host/lsp/client.js';

describe('lsp windows spawn hardening', () => {
  it('only routes .cmd/.bat through a shell on win32', () => {
    expect(shouldUseShellForBinary('C:\\tools\\typescript-language-server.cmd', 'win32')).toBe(
      true,
    );
    expect(shouldUseShellForBinary('C:\\tools\\server.BAT', 'win32')).toBe(true);
    expect(shouldUseShellForBinary('C:\\tools\\server.exe', 'win32')).toBe(false);
    expect(shouldUseShellForBinary('/usr/bin/typescript-language-server.cmd', 'darwin')).toBe(
      false,
    );
  });

  it('uses taskkill tree termination on win32 and plain kill elsewhere', () => {
    const runTaskkill = vi.fn(() => ({
      error: undefined,
      status: 0,
    })) as unknown as typeof spawnSync;
    const winChild = { pid: 4321, kill: vi.fn() };
    terminateProcessTree(winChild as never, 'win32', runTaskkill);
    expect(runTaskkill).toHaveBeenCalledWith('taskkill', ['/pid', '4321', '/t', '/f'], {
      stdio: 'ignore',
    });
    expect(winChild.kill).not.toHaveBeenCalled();

    const posixTaskkill = vi.fn();
    const posixChild = { pid: 4321, kill: vi.fn() };
    terminateProcessTree(posixChild as never, 'darwin', posixTaskkill as never);
    expect(posixTaskkill).not.toHaveBeenCalled();
    expect(posixChild.kill).toHaveBeenCalledTimes(1);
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
