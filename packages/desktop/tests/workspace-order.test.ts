import { describe, expect, it } from 'vitest';
import { type WorkspaceSpace, upsertWorkspaceSpace } from '../src/renderer/stores/index.js';

describe('upsertWorkspaceSpace', () => {
  const defaultSpace: WorkspaceSpace = {
    id: 'default',
    kind: 'default',
    name: '默认空间',
    root: '/tmp/default',
    trusted: true,
    trustToken: 'tok-default',
  };
  const alpha: WorkspaceSpace = {
    id: 'ws-a',
    kind: 'project',
    name: 'my-skills',
    root: '/tmp/my-skills',
    trusted: true,
    trustToken: 'tok-a',
  };
  const beta: WorkspaceSpace = {
    id: 'ws-b',
    kind: 'project',
    name: 'aigc',
    root: '/tmp/aigc',
    trusted: true,
    trustToken: 'tok-b',
  };
  const gamma: WorkspaceSpace = {
    id: 'ws-c',
    kind: 'project',
    name: 'kapibala',
    root: '/tmp/kapibala',
    trusted: true,
    trustToken: 'tok-c',
  };

  it('切换或更新已有项目时保持原顺序不变，不把被点击项目提到顶部', () => {
    const initial = [defaultSpace, alpha, beta, gamma];
    const afterSelectBeta = upsertWorkspaceSpace(initial, { ...beta, name: 'aigc' });
    expect(afterSelectBeta.map((item) => item.id)).toEqual(['default', 'ws-a', 'ws-b', 'ws-c']);

    const afterSelectGamma = upsertWorkspaceSpace(afterSelectBeta, { ...gamma, trusted: false });
    expect(afterSelectGamma.map((item) => item.id)).toEqual(['default', 'ws-a', 'ws-b', 'ws-c']);
    expect(afterSelectGamma[3]?.trusted).toBe(false);
  });

  it('新增默认空间置顶，新增项目追加在末尾', () => {
    const withProjects = [alpha, beta];
    const withDefault = upsertWorkspaceSpace(withProjects, defaultSpace);
    expect(withDefault.map((item) => item.id)).toEqual(['default', 'ws-a', 'ws-b']);

    const withGamma = upsertWorkspaceSpace(withDefault, gamma);
    expect(withGamma.map((item) => item.id)).toEqual(['default', 'ws-a', 'ws-b', 'ws-c']);
  });
});
