import type { ChildProcess } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import {
  confirmProcessTreeStopped,
  createNativeBashGroup,
  forceProcessTree,
  stopProcessTree,
} from '../src/capabilities/shell/process-tree.js';

const { spawnSync } = vi.hoisted(() => ({ spawnSync: vi.fn() }));
vi.mock('node:child_process', () => ({ spawnSync }));

it.each([
  ['TERM', stopProcessTree],
  ['KILL', forceProcessTree],
] as const)('核验 taskkill 已回收的 Git Bash 进程组（%s）', async (signal, terminate) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const environment = {
      kind: 'bash' as const,
      executable: 'bash.exe',
      executableDigest: 'test',
      cwd: 'C:\\workspace',
    };
    const child = { pid: 123 } as ChildProcess;
    const group = createNativeBashGroup(environment)!;
    group.accept(`${group.token}:456\n`);
    spawnSync
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ status: 1 })
      .mockReturnValueOnce({ status: 0, stdout: 'PID PPID PGID\n' });

    const delivered = terminate(child, group);

    expect(spawnSync.mock.calls.map(([, args]) => args)).toEqual([
      ['/PID', '123', '/T', '/F'],
      ['--noprofile', '--norc', '-c', `kill -${signal} -- -456`],
    ]);
    await expect(confirmProcessTreeStopped(child, delivered, group)).resolves.toBe(true);
    expect(spawnSync.mock.lastCall?.[1]).toEqual(['--noprofile', '--norc', '-c', 'ps -l']);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    spawnSync.mockReset();
  }
});
