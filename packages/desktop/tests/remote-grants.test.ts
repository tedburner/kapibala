import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoteGrantStore } from '../src/main/remote/grants.js';

const directories: string[] = [];

function store(): RemoteGrantStore {
  const directory = mkdtempSync(join(tmpdir(), 'kapibala-grants-'));
  directories.push(directory);
  return new RemoteGrantStore(directory);
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('RemoteGrantStore', () => {
  it('默认关闭共享且没有任何设备', () => {
    const grants = store();
    expect(grants.enabled).toBe(false);
    expect(grants.sharing).toMatchObject({ canSend: false, canApprove: false });
    expect(grants.devices).toEqual([]);
    expect(grants.snapshot()).toEqual({
      kind: 'grants',
      revision: 0,
      sharingEnabled: false,
      devices: [],
    });
  });

  it('共享关闭时快照不下发任何设备', () => {
    const grants = store();
    grants.pairDevice({ deviceKey: 'a'.repeat(64), deviceName: 'Phone', workspaces: ['w1'] });
    expect(grants.snapshot().devices).toEqual([]);
    grants.updateSharing({ enabled: true, workspaces: ['w1'] });
    expect(grants.snapshot().devices).toHaveLength(1);
    expect(grants.devices[0]).toMatchObject({ canSend: false, canApprove: false });
    grants.updateSharing({ canSend: true });
    expect(grants.snapshot().devices[0]).toMatchObject({ canSend: true, canApprove: false });
    grants.updateDevice('a'.repeat(64), { canSend: false });
    grants.updateSharing({ canApprove: true });
    expect(grants.snapshot().devices[0]).toMatchObject({ canSend: false, canApprove: true });
  });

  it('设备授权按全局工作区与能力上限收窄', () => {
    const grants = store();
    grants.updateSharing({ enabled: true, workspaces: ['w1'], canSend: true, canApprove: false });
    grants.pairDevice({
      deviceKey: 'b'.repeat(64),
      deviceName: 'Laptop',
      workspaces: ['w1', 'w2'],
    });
    const [device] = grants.snapshot().devices;
    expect(device?.workspaces).toEqual(['w1']);
    expect(device?.canSend).toBe(true);
    expect(device?.canApprove).toBe(false);
  });

  it('撤销设备后快照不再包含它', () => {
    const grants = store();
    grants.updateSharing({ enabled: true, workspaces: ['w1'] });
    grants.pairDevice({ deviceKey: 'c'.repeat(64), deviceName: 'Tablet', workspaces: ['w1'] });
    expect(grants.revoke('c'.repeat(64))).toBe(true);
    expect(grants.revoke('c'.repeat(64))).toBe(false);
    expect(grants.snapshot().devices).toEqual([]);
  });

  it('关闭共享会推进所有设备代际，重新开启后旧连接仍需要重新认证', () => {
    const grants = store();
    grants.updateSharing({ enabled: true, workspaces: ['w1'] });
    grants.pairDevice({ deviceKey: 'd'.repeat(64), deviceName: 'Desktop', workspaces: ['w1'] });
    const before = grants.device('d'.repeat(64))?.generation;
    grants.updateSharing({ enabled: false });
    expect(grants.device('d'.repeat(64))?.generation).toBe((before ?? 0) + 1);
  });

  it('移除工作区只推进受影响设备代际，撤销发送权限再次推进', () => {
    const grants = store();
    grants.updateSharing({ enabled: true, workspaces: ['a', 'b'], canSend: true });
    for (const id of ['a', 'b'])
      grants.pairDevice({ deviceKey: id.repeat(64), deviceName: id, workspaces: [id] });
    grants.updateSharing({ workspaces: ['b'] });
    expect(grants.device('a'.repeat(64))?.generation).toBe(2);
    expect(grants.device('b'.repeat(64))?.generation).toBe(1);
    grants.updateSharing({ canSend: false });
    expect(grants.device('b'.repeat(64))?.generation).toBe(2);
  });

  it('重复配对推进代际并合并工作区', () => {
    const grants = store();
    grants.updateSharing({ enabled: true, workspaces: ['w1', 'w2'] });
    const first = grants.pairDevice({
      deviceKey: 'e'.repeat(64),
      deviceName: 'Old',
      workspaces: ['w1'],
    });
    const second = grants.pairDevice({
      deviceKey: 'e'.repeat(64),
      deviceName: 'New',
      workspaces: ['w1', 'w2', 'w2'],
    });
    expect(second.deviceName).toBe('New');
    expect(second.workspaces).toEqual(['w1', 'w2']);
    expect(second.generation).toBe(first.generation + 1);
    expect(grants.devices).toHaveLength(1);
  });

  it('持久化后重新读取，授权与共享设置保持一致且文件仅本人可读写', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kapibala-grants-'));
    directories.push(directory);
    const grants = new RemoteGrantStore(directory);
    grants.updateSharing({ enabled: true, workspaces: ['w1'] });
    grants.pairDevice({ deviceKey: 'f'.repeat(64), deviceName: 'Kept', workspaces: ['w1'] });

    const reopened = new RemoteGrantStore(directory);
    expect(reopened.enabled).toBe(true);
    expect(reopened.sharing.workspaces).toEqual(['w1']);
    expect(reopened.devices.map((device) => device.deviceName)).toEqual(['Kept']);
    if (process.platform !== 'win32')
      expect(statSync(join(directory, '.kapibala', 'remote', 'grants.json')).mode & 0o777).toBe(
        0o600,
      );
  });

  it('先配对后勾选共享工作区时，未单独限制的设备自动同步新增工作区', () => {
    const grants = store();
    grants.updateSharing({ enabled: true, workspaces: [] });
    grants.pairDevice({ deviceKey: '1'.repeat(64), deviceName: 'Follow', workspaces: [] });
    grants.pairDevice({ deviceKey: '2'.repeat(64), deviceName: 'Scoped', workspaces: [] });
    grants.updateDevice('2'.repeat(64), { workspaces: ['only'] });

    grants.updateSharing({ workspaces: ['ws1', 'ws2'] });
    const snapshot = grants.snapshot();
    expect(snapshot.devices.find((d) => d.deviceKey === '1'.repeat(64))?.workspaces).toEqual([
      'ws1',
      'ws2',
    ]);
    expect(snapshot.devices.find((d) => d.deviceKey === '2'.repeat(64))?.workspaces).toEqual([]);
  });

  it('授权文件损坏时拒绝启用，而不是退化成全部放行', async () => {
    const { writeFileSync } = await import('node:fs');
    const directory = mkdtempSync(join(tmpdir(), 'kapibala-grants-'));
    directories.push(directory);
    const grants = new RemoteGrantStore(directory);
    grants.updateSharing({ enabled: true, workspaces: ['w1'] });
    writeFileSync(join(directory, '.kapibala', 'remote', 'grants.json'), '{"version":2}');
    expect(() => new RemoteGrantStore(directory)).toThrow('REMOTE_STORAGE_UNAVAILABLE');
  });
});
