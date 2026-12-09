import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PermissionPolicy } from '../src/capabilities/security/permissions.js';
import {
  DarwinSeatbeltBackend,
  compileSeatbeltProfile,
} from '../src/capabilities/shell/sandbox-darwin.js';
import { buildBwrapArgs } from '../src/capabilities/shell/sandbox-linux.js';
import {
  buildDefaultDeniedReadPaths,
  buildDefaultSandboxPolicy,
} from '../src/capabilities/shell/sandbox-policy.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M1a POSIX OS sandbox & permission escalation', () => {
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

  it('Linux bwrap keeps --unshare-net for loopback and blocks missing protected paths', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-bwrap-'));
    tempDirs.push(ws);
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
    const policy = buildDefaultSandboxPolicy(ws, { network: 'loopback' });
    const args = buildBwrapArgs({
      executable: '/bin/sh',
      args: ['-c', 'echo hi'],
      cwd: ws,
      policy,
    });
    expect(args).toContain('--unshare-net');
    const realWs = fs.realpathSync.native(ws);
    // 缺失的 .env 与 .git/hooks 必须被预先封堵
    expect(args).toContain(path.join(realWs, '.env'));
    expect(args).toContain(path.join(realWs, '.git', 'hooks'));
    expect(args).toContain('--remount-ro');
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
