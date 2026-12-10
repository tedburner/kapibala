import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionPolicy } from '../src/capabilities/security/permissions.js';
import {
  DarwinSeatbeltBackend,
  compileSeatbeltProfile,
} from '../src/capabilities/shell/sandbox-darwin.js';
import { buildBwrapArgs } from '../src/capabilities/shell/sandbox-linux.js';
import {
  type OsSandboxBackend,
  buildDefaultDeniedReadPaths,
  buildDefaultSandboxPolicy,
} from '../src/capabilities/shell/sandbox-policy.js';
import { createRunCommandTool } from '../src/capabilities/shell/tool.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M1a POSIX OS sandbox & permission escalation', () => {
  it.each([{ sandbox_escalation: 'network-only' as const }, {}])(
    'rejects execution when the requested Linux sandbox is unavailable (%j)',
    async (input) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-sandbox-unavailable-'));
      tempDirs.push(root);
      const wrapSpawn = vi.fn();
      const tool = createRunCommandTool(
        { kind: 'bash', executable: process.execPath, executableDigest: 'test', cwd: root },
        {
          sandboxBackend: {
            kind: 'bwrap',
            supportsNetworkIsolation: true,
            probe: async () => ({
              kind: 'bwrap',
              available: false,
              supportsNetworkIsolation: false,
              reason: 'bwrap_not_installed',
            }),
            wrapSpawn,
            classifyDenial: () => ({ denied: false, reason: 'unknown' }),
          },
        },
      );

      const context = { rootDir: root, managedResultsDir: path.join(root, 'results') };
      await expect(tool.execute({ command: ':', ...input }, context)).rejects.toMatchObject({
        code: 'SANDBOX_UNAVAILABLE',
      });
      await expect(
        tool.execute({ command: ':', run_in_background: true, ...input }, context),
      ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
      expect(wrapSpawn).not.toHaveBeenCalled();
    },
  );

  it('keeps the workspace and sensitive-file policy when only network access is elevated', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-sandbox-network-only-'));
    tempDirs.push(root);
    const wrapSpawn = vi.fn<OsSandboxBackend['wrapSpawn']>(async ({ env }) => ({
      executable: process.execPath,
      args: ['-e', ''],
      env,
    }));
    const tool = createRunCommandTool(
      { kind: 'bash', executable: process.execPath, executableDigest: 'test', cwd: root },
      {
        sandboxBackend: {
          kind: 'bwrap',
          supportsNetworkIsolation: true,
          probe: async () => ({ kind: 'bwrap', available: true, supportsNetworkIsolation: true }),
          wrapSpawn,
          classifyDenial: () => ({ denied: false, reason: 'unknown' }),
        },
      },
    );
    const result = await tool.execute(
      { command: ':', sandbox_escalation: 'network-only' },
      { rootDir: root, managedResultsDir: path.join(root, 'results') },
    );

    expect(result).toMatchObject({ exitCode: 0, sandboxBackend: 'bwrap' });
    expect(wrapSpawn.mock.calls[0]?.[0].policy).toEqual({
      ...buildDefaultSandboxPolicy(root),
      network: 'allowed',
    });
  });

  it('deniedReadPaths isolates sensitive ~/.kapibala subpaths without blocking current managed worktree', () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-home-'));
    tempDirs.push(fakeHome);
    const activeWt = path.join(fakeHome, '.kapibala', 'worktrees', 'abcd', 'repo');
    const otherWt = path.join(fakeHome, '.kapibala', 'worktrees', 'ef01', 'other');
    fs.mkdirSync(activeWt, { recursive: true });
    fs.mkdirSync(otherWt, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.kapibala', 'mcp-oauth'), { recursive: true });

    const denied = buildDefaultDeniedReadPaths(activeWt, fakeHome);
    const realHome = fs.realpathSync.native(fakeHome);
    expect(denied).not.toContain(path.join(realHome, '.kapibala'));
    expect(denied).toContain(path.join(realHome, '.kapibala', 'mcp-oauth'));
    expect(denied).toContain(path.join(realHome, '.ssh'));
    expect(denied).toContain(path.dirname(fs.realpathSync.native(otherWt)));
    expect(denied).not.toContain(path.dirname(fs.realpathSync.native(activeWt)));
  });

  it('Linux bwrap keeps --unshare-net for loopback and only mounts existing protected paths', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-bwrap-'));
    tempDirs.push(ws);
    fs.mkdirSync(path.join(ws, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.env'), 'A=1\n', 'utf8');
    const policy = buildDefaultSandboxPolicy(ws, { network: 'loopback' });
    const args = buildBwrapArgs({
      executable: '/bin/sh',
      args: ['-c', 'echo hi'],
      cwd: ws,
      policy,
    });
    expect(args).toContain('--unshare-net');
    const realWs = fs.realpathSync.native(ws);
    // 已存在的 .env 与 .git/hooks 以只读 bind 遮蔽
    expect(args).toContain(path.join(realWs, '.env'));
    expect(args).toContain(path.join(realWs, '.git', 'hooks'));
    // 缺失的 .git/config 与 .kapibala 绝不生成挂载点，否则会凭空写入宿主工作区
    expect(args).not.toContain(path.join(realWs, '.git', 'config'));
    expect(args).not.toContain(path.join(realWs, '.kapibala'));
  });

  it('PermissionPolicy enforces unknown=ask, cron write=ask, and escalation bypasses cache', () => {
    const policy = new PermissionPolicy();
    const baseShell = { command: 'node -e "1"', interpreter: 'bash', cwd: '/tmp/ws' };

    expect(
      policy.decide({
        mode: 'Auto',
        toolName: 'run_command',
        capabilities: ['exec'],
        dangerous: true,
        shell: baseShell,
        commandClass: 'unknown',
        sandboxActive: true,
        sandboxSupportsNetworkIsolation: true,
      }).decision,
    ).toBe('ask');

    expect(
      policy.decide({
        mode: 'Auto',
        toolName: 'run_command',
        capabilities: ['exec'],
        dangerous: true,
        shell: { ...baseShell, sandboxEscalation: 'network-only' },
        commandClass: 'workspace-write',
        cachedApproval: true,
        sandboxActive: true,
        sandboxSupportsNetworkIsolation: true,
      }).decision,
    ).toBe('ask');

    expect(
      policy.decide({
        mode: 'Auto',
        toolName: 'run_command',
        capabilities: ['exec'],
        dangerous: true,
        shell: baseShell,
        commandClass: 'network',
        sandboxActive: true,
        sandboxSupportsNetworkIsolation: false,
      }).decision,
    ).toBe('ask');

    expect(
      policy.decide({
        mode: 'FullAccess',
        toolName: 'cron_create',
        capabilities: [],
      }).decision,
    ).toBe('ask');

    expect(
      policy.decide({
        mode: 'FullAccess',
        toolName: 'run_command',
        capabilities: ['exec'],
        dangerous: true,
        shell: { ...baseShell, sandboxEscalation: 'network-only' },
        commandClass: 'network',
        sandboxActive: true,
        sandboxSupportsNetworkIsolation: true,
      }).decision,
    ).toBe('allow');
  });

  it.skipIf(process.platform !== 'darwin')(
    'macOS Seatbelt enforces workspace write boundary, blocks missing .env creation, and blocks deniedReadPaths',
    async () => {
      const backend = new DarwinSeatbeltBackend();
      const probe = await backend.probe();
      if (!probe.available) return;

      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-sb-'));
      tempDirs.push(root);
      const ws = path.join(root, 'ws');
      const outside = path.join(root, 'outside');
      const fakeHome = path.join(root, 'home');
      const secretDir = path.join(fakeHome, '.kapibala', 'mcp-oauth');
      fs.mkdirSync(ws, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.mkdirSync(secretDir, { recursive: true });
      const secretFile = path.join(secretDir, 'tok.json');
      fs.writeFileSync(secretFile, '{"access_token":"secret"}');

      const policy = buildDefaultSandboxPolicy(ws, {
        network: 'denied',
        homeDir: fakeHome,
        sessionTempDir: path.join(root, 'tmp'),
      });
      expect(compileSeatbeltProfile(policy)).toContain('deny file-read*');

      // 1. 工作区内写入成功
      const okWrap = await backend.wrapSpawn({
        executable: '/bin/sh',
        args: ['-c', `echo ok > "${path.join(ws, 'ok.txt')}"`],
        cwd: ws,
        env: { PATH: '/usr/bin:/bin' },
        policy,
      });
      execFileSync(okWrap.executable, okWrap.args, { cwd: ws, env: okWrap.env });
      expect(fs.readFileSync(path.join(ws, 'ok.txt'), 'utf8').trim()).toBe('ok');

      // 2. 工作区外写入失败
      const outsideWrap = await backend.wrapSpawn({
        executable: '/bin/sh',
        args: ['-c', `echo bad > "${path.join(outside, 'bad.txt')}"`],
        cwd: ws,
        env: { PATH: '/usr/bin:/bin' },
        policy,
      });
      expect(() =>
        execFileSync(outsideWrap.executable, outsideWrap.args, {
          cwd: ws,
          env: outsideWrap.env,
          stdio: 'pipe',
        }),
      ).toThrow();

      // 3. 缺失硬禁路径 .env 不可被新建
      const envWrap = await backend.wrapSpawn({
        executable: '/bin/sh',
        args: ['-c', `echo SECRET=1 > "${path.join(ws, '.env')}"`],
        cwd: ws,
        env: { PATH: '/usr/bin:/bin' },
        policy,
      });
      expect(() =>
        execFileSync(envWrap.executable, envWrap.args, {
          cwd: ws,
          env: envWrap.env,
          stdio: 'pipe',
        }),
      ).toThrow();
      expect(fs.existsSync(path.join(ws, '.env'))).toBe(false);

      // 4. 禁读路径 ~/.kapibala/mcp-oauth 不可被读取
      const readWrap = await backend.wrapSpawn({
        executable: '/bin/sh',
        args: ['-c', `cat "${secretFile}"`],
        cwd: ws,
        env: { PATH: '/usr/bin:/bin' },
        policy,
      });
      expect(() =>
        execFileSync(readWrap.executable, readWrap.args, {
          cwd: ws,
          env: readWrap.env,
          stdio: 'pipe',
        }),
      ).toThrow();
    },
  );
});
