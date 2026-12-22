import { execFileSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { appendMainFallbackLog, queryLogsFromMainDisk } from '../src/main/main-logger.js';
import { RemoteGrantStore } from '../src/main/remote/grants.js';
import { RemoteHostStore } from '../src/main/remote/hosts.js';
import { loadRemoteIdentity } from '../src/main/remote/identity.js';

import { RemoteWindowManager } from '../src/main/remote/windows.js';

vi.mock('electron', () => ({ MessageChannelMain: class {} }));

const homes: string[] = [];
function setup() {
  const home = mkdtempSync(join(tmpdir(), 'kpbl-identity-'));
  homes.push(home);
  const identity = loadRemoteIdentity(home);
  const directory = join(home, '.kapibala', 'remote');
  return { home, directory, file: join(directory, 'identity.json'), identity };
}
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

it('私钥有多个硬链接时拒绝继续使用', () => {
  const { home, file } = setup();
  linkSync(file, join(home, 'copy'));
  expect(() => loadRemoteIdentity(home)).toThrow('REMOTE_STORAGE_UNAVAILABLE');
}, 20000);

it.skipIf(process.platform === 'win32')('私钥与目录按本人权限创建，重读保持设备身份', () => {
  const { home, file, directory, identity } = setup();
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(directory).mode & 0o777).toBe(0o700);
  expect(loadRemoteIdentity(home).deviceKey).toBe(identity.deviceKey);
});

it.runIf(process.platform === 'win32')(
  'Windows 目录和文件均切断继承且仅允许本机用户和管理主体',
  () => {
    const { directory, file } = setup();
    for (const target of [directory, file]) {
      const report = JSON.parse(
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `
      $path=$env:KPBL_TEST_TARGET
      $info=if ([System.IO.Directory]::Exists($path)) { New-Object System.IO.DirectoryInfo $path } else { New-Object System.IO.FileInfo $path }
      $acl=$info.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)
      $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
      @{ protected=$acl.AreAccessRulesProtected; user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ids=@($rules | ForEach-Object { $_.IdentityReference.Value }) } | ConvertTo-Json -Compress
    `,
          ],
          { env: { ...process.env, KPBL_TEST_TARGET: target }, encoding: 'utf8' },
        ),
      ) as { protected: boolean; user: string; ids: string[] };
      expect(report.protected).toBe(true);
      expect(new Set(report.ids)).toEqual(new Set([report.user, 'S-1-5-18', 'S-1-5-32-544']));
    }
  },
  20000,
);

it.skipIf(process.platform === 'win32')(
  '授权和主机记录拒绝链接，原有固定临时文件不参与写入',
  () => {
    const { home, directory } = setup();
    const sentinel = join(home, 'sentinel');
    writeFileSync(sentinel, 'keep');
    for (const name of ['hosts', 'grants']) {
      const file = join(directory, `${name}.json`);
      symlinkSync(sentinel, `${file}.tmp`);
      if (name === 'hosts')
        new RemoteHostStore(home).upsert({
          name: 'test',
          url: 'ws://10.0.0.1:47831/kapibala',
          hostStaticKey: new Uint8Array(32),
        });
      else new RemoteGrantStore(home).updateSharing({ enabled: false });
      expect(readFileSync(sentinel, 'utf8')).toBe('keep');
      const read = () =>
        name === 'hosts' ? new RemoteHostStore(home) : new RemoteGrantStore(home);
      linkSync(file, `${file}.copy`);
      expect(read).toThrow('REMOTE_STORAGE_UNAVAILABLE');
      rmSync(file);
      symlinkSync(sentinel, file);
      expect(read).toThrow('REMOTE_STORAGE_UNAVAILABLE');
    }
  },
);
it('配对预检和落盘失败都不发布新主机', () => {
  const { home, directory } = setup();
  const hosts = new RemoteHostStore(home);
  const host = hosts.prepare({
    name: 'test',
    url: 'ws://10.0.0.1:47831/kapibala',
    hostStaticKey: new Uint8Array(32),
  });
  expect(hosts.list()).toHaveLength(0);
  mkdirSync(join(directory, 'hosts.json'));
  expect(() => hosts.upsert({ ...host, lastSeenAt: Date.now() })).toThrow(
    'REMOTE_STORAGE_UNAVAILABLE',
  );
  expect(hosts.list()).toHaveLength(0);
});
it('主进程离线安全事件写入审计分片，仅保留摘要与传输枚举', () => {
  const { home } = setup();
  const fields = { deviceDigest: 'a'.repeat(64), transport: 'lan' };
  appendMainFallbackLog(home, {
    level: 'info',
    event: 'remote.device_paired',
    fields: { ...fields, secret: 'ignored' },
  });
  expect(queryLogsFromMainDisk(home, { channel: 'audit' })).toMatchObject([
    { event: 'remote.device_paired', domain: 'host.remote', fields },
  ]);
});

it('重配失败后仍可使用已保存的主机，不会用候选地址覆盖原记录', async () => {
  const { home, identity } = setup();
  const hosts = new RemoteHostStore(home);
  const saved = hosts.upsert({
    name: '主机',
    url: 'ws://10.0.0.1:47831/kapibala',
    hostStaticKey: identity.staticPublicKey,
  });
  const manager = new RemoteWindowManager({
    hosts,
    identity: () => identity,
    deviceName: 'test',
    locale: () => 'zh-CN',
    audit: () => {},
    notifyMain: () => {},
    createWindow: () => {
      throw new Error('unexpected');
    },
  });
  manager.pair({ ...saved, url: 'invalid' }, new Uint8Array(32));
  expect(manager.summaries()[0]?.provisional).toBe(true);
  await vi.waitFor(() => expect(manager.summaries()[0]?.phase).toBe('failed'));
  expect(manager.summaries()[0]?.provisional).toBeUndefined();
  expect(manager.summaries()[0]?.url).toBe(saved.url);
  expect(new RemoteHostStore(home).get(saved.hostId)).toEqual(saved);
}, 20000);

it('独立窗口与主窗口按已配对主机恢复未决回执，解除配对后清除', () => {
  const { home, identity } = setup();
  const hosts = new RemoteHostStore(home);
  const input = {
    name: '主机',
    url: 'ws://10.0.0.1:47831/kapibala',
    hostStaticKey: identity.staticPublicKey,
  };
  const { hostId } = hosts.upsert(input);
  hosts.receipts(hostId).set('["ws","conversation"]', 'op');
  const reopened = new RemoteHostStore(home);
  expect(reopened.receipts(hostId).get('["ws","conversation"]')).toBe('op');
  reopened.remove(hostId);
  expect(() => reopened.receipts(hostId)).toThrow('FORBIDDEN');
  reopened.upsert(input);
  expect(reopened.receipts(hostId).has('["ws","conversation"]')).toBe(false);
});
