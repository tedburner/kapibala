import * as remoteMethods from '@kiturone/kapibala-protocol/remote';
import { describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { RemoteGrantStore } from '../src/agent-host/remote/grants.js';
import type {
  RemoteCallContext,
  RemoteMethodHandler,
} from '../src/agent-host/remote/host-endpoint.js';
import { RemoteMethodTable } from '../src/agent-host/remote/host-endpoint.js';
import type { RemoteLifecycleContext } from '../src/agent-host/remote/lifecycle.js';
import { registerRemoteWorkbenchMethods } from '../src/agent-host/remote/workbench.js';
import { keepCreatedSessionAfterAttachFailure } from '../src/renderer/remote/remote-model.js';
import {
  type PendingCreatedSession,
  reusableCreatedSession,
} from '../src/renderer/remote/useRemoteActions.js';
import { PARAMS } from '../src/shared/contracts.js';
import type { Output } from '../src/shared/contracts.js';

type Shape = { shape?: Record<string, unknown> };
const keysOf = (schema: Shape | undefined): string[] => Object.keys(schema?.shape ?? {}).sort();

/** 把协议侧的 `XxxYyyParams` 名称换算成宿主契约的方法名（`XxxYyyParams` → `xxx.yyy`）。 */
function methodNameOf(exportName: string): string {
  const base = exportName.replace(/Params$/, '');
  const split = base.slice(1).search(/[A-Z]/) + 1;
  return `${base.slice(0, split).toLowerCase()}.${base.slice(split, split + 1).toLowerCase()}${base.slice(split + 1)}`;
}

/**
 * 参数被原样转发到宿主同名契约的「透传型」远程方法。
 * 其余远程方法（如以 `subscriptionId` 代替 `sessionId` 的订阅类方法）与宿主契约是刻意的不同形态，不在此列。
 */
const PASSTHROUGH_METHODS = [
  'checkpoint.list',
  'checkpoint.diff',
  'workspace.listFiles',
  'workspace.readFile',
  'session.archive',
  'reference.candidates',
  'reference.search',
] as const;

function callContext(params: unknown): RemoteCallContext {
  return {
    generation: { hostInstanceId: 'host', controlEpoch: 1 },
    connection: {
      connectionId: 'conn-1',
      deviceKey: 'a'.repeat(64),
      deviceName: 'Client',
      transport: 'lan',
      grantGeneration: 1,
    },
    params,
  };
}

/** 统一经微任务调用：处理函数同步抛出的错误也以 rejection 形式交给断言。 */
function invoke(table: RemoteMethodTable, name: string, params: unknown): Promise<unknown> {
  return Promise.resolve().then(() => table.get(name)!(callContext(params)));
}

/** 按 `RemoteService.scope` 的方式登记：先用协议 schema 解析原始参数，失败即 `INVALID_REQUEST`。 */
function registerWorkbench(ctx: {
  host?: Record<string, unknown>;
  invalidateConversation?: RemoteLifecycleContext['invalidateConversation'];
}): RemoteMethodTable {
  const table = new RemoteMethodTable();
  const reg = <T, R>(
    name: string,
    schema: z.ZodType<T>,
    fn: (context: RemoteCallContext, p: T, key: string) => R,
  ) => {
    const handler: RemoteMethodHandler = (context) => {
      const parsed = schema.safeParse(context.params);
      if (!parsed.success) throw new Error('INVALID_REQUEST');
      return fn(context, parsed.data, context.connection.deviceKey);
    };
    table.register(name, handler);
  };
  registerRemoteWorkbenchMethods(reg, {
    host: {},
    requireWorkspace: () => true,
    bumpSummary: () => {},
    ...ctx,
  } as unknown as RemoteLifecycleContext);
  return table;
}

describe('协议远程 schema 与宿主 contracts 的契约一致性', () => {
  it('透传型方法的参数字段集合与宿主契约完全一致', () => {
    const schemas = remoteMethods as unknown as Record<string, Shape>;
    const byMethod = new Map(
      Object.entries(schemas)
        .filter(([name, schema]) => name.endsWith('Params') && schema.shape)
        .map(([name, schema]) => [methodNameOf(name), schema] as const),
    );
    for (const method of PASSTHROUGH_METHODS) {
      const remote = byMethod.get(method);
      const host = (PARAMS as Record<string, Shape>)[method];
      expect(remote, `协议侧缺少 ${method} 的参数 schema`).toBeDefined();
      expect(host, `宿主契约缺少 ${method}`).toBeDefined();
      expect(keysOf(remote), method).toEqual(keysOf(host));
    }
  });

  it('全部远程参数 schema 都是 strict，未知字段一律拒绝', () => {
    for (const [name, schema] of Object.entries(remoteMethods as Record<string, unknown>)) {
      if (!name.endsWith('Params')) continue;
      const parsed = (schema as z.ZodType<Record<string, unknown>>).safeParse({
        __unknown_field__: 1,
      });
      expect(parsed.success, name).toBe(false);
    }
  });

  it('检查点参数以 ordinal 定位，checkpointId 已从协议中移除', () => {
    const base = { workspaceId: 'ws-1', conversationId: 'conv-1' };
    expect(remoteMethods.CheckpointDiffParams.safeParse({ ...base, ordinal: 0 }).success).toBe(
      true,
    );
    expect(
      remoteMethods.CheckpointDiffParams.safeParse({
        ...base,
        fromOrdinal: 0,
        toOrdinal: 1,
        includeLiveWorktree: true,
      }).success,
    ).toBe(true);
    expect(
      remoteMethods.CheckpointDiffParams.safeParse({ ...base, checkpointId: 'cp-1' }).success,
    ).toBe(false);
    expect(
      remoteMethods.CheckpointListParams.safeParse({ ...base, sessionId: 's-1' }).success,
    ).toBe(true);
  });
});

describe('远程工作台方法经协议 schema 转发到宿主', () => {
  const diff: Output<'checkpoint.diff'> = {
    available: true,
    additions: 3,
    deletions: 1,
    truncated: false,
    files: [
      {
        path: 'src/a.ts',
        status: 'modified',
        additions: 3,
        deletions: 1,
        binary: false,
        patch: '--- a/src/a.ts\n+++ b/src/a.ts\n+sk-secret-1234 C:\\Users\\alice\\notes.txt\n',
        truncated: false,
      },
      {
        path: 'logo.bin',
        status: 'added',
        additions: 0,
        deletions: 0,
        binary: true,
        patch: '',
        truncated: true,
      },
    ],
  };
  const captureRedactor = (text: string) => text.replace(/sk-[a-z0-9-]+/g, '[SECRET]');

  it('checkpoint.diff 把 ordinal 透传给宿主并返回逐文件 patch（已脱敏），不再有顶层 patch', async () => {
    const diffCheckpoints = vi.fn(async () => diff);
    const table = registerWorkbench({
      host: { diffCheckpoints, settings: { captureRedactor: () => captureRedactor } },
    });
    const res = (await table.get('checkpoint.diff')!(
      callContext({
        workspaceId: 'ws-1',
        conversationId: 'conv-1',
        ordinal: 2,
      }),
    )) as Output<'checkpoint.diff'>;

    expect(diffCheckpoints).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      conversationId: 'conv-1',
      ordinal: 2,
    });
    expect(res.available).toBe(true);
    expect(res.files).toHaveLength(2);
    expect(res.files[0].patch).toContain('[SECRET]');
    expect(res.files[0].patch).not.toContain('sk-secret-1234');
    expect(res.files[0].patch).not.toContain('C:\\Users\\alice');
    expect(res.files[1].binary).toBe(true);
    expect(res).not.toHaveProperty('patch');
  });

  it('checkpoint.diff 拒绝已废弃的 checkpointId 参数', async () => {
    const diffCheckpoints = vi.fn(async () => diff);
    const table = registerWorkbench({
      host: { diffCheckpoints, settings: { captureRedactor: () => captureRedactor } },
    });
    await expect(
      invoke(table, 'checkpoint.diff', {
        workspaceId: 'ws-1',
        conversationId: 'conv-1',
        checkpointId: 'cp-1',
      }),
    ).rejects.toThrow('INVALID_REQUEST');
    expect(diffCheckpoints).not.toHaveBeenCalled();
  });

  it('checkpoint.list 透传 sessionId 给宿主', async () => {
    const listCheckpoints = vi.fn(async () => ({ items: [] }));
    const table = registerWorkbench({ host: { listCheckpoints } });
    await table.get('checkpoint.list')!(callContext({ workspaceId: 'ws-1', sessionId: 's-1' }));
    expect(listCheckpoints).toHaveBeenCalledWith({ workspaceId: 'ws-1', sessionId: 's-1' });
  });

  it('workspace.listFiles / readFile 透传 worktreeId 以便浏览受管工作树', async () => {
    const listFiles = vi.fn(() => ({ files: ['src/a.ts'] }));
    const readFile = vi.fn(() => ({ path: 'src/a.ts', content: 'x' }));
    const table = registerWorkbench({ host: { listFiles, readFile } });
    await table.get('workspace.listFiles')!(
      callContext({ workspaceId: 'ws-1', query: 'a.ts', worktreeId: 'wt-1' }),
    );
    await table.get('workspace.readFile')!(
      callContext({ workspaceId: 'ws-1', path: 'src/a.ts', worktreeId: 'wt-1' }),
    );
    expect(listFiles).toHaveBeenCalledWith('ws-1', 'a.ts', 'wt-1');
    expect(readFile).toHaveBeenCalledWith('ws-1', 'src/a.ts', 'wt-1');
  });

  it('session.archive 在宿主写盘成功后才释放订阅；写盘失败时订阅保持不变', async () => {
    const invalidateConversation = vi.fn();
    const archiveSession = vi.fn(async () => {});
    const table = registerWorkbench({
      host: { grants: { allowsSend: () => true }, archiveSession },
      invalidateConversation,
    });
    await table.get('session.archive')!(
      callContext({ workspaceId: 'ws-1', conversationId: 'conv-1' }),
    );
    expect(archiveSession).toHaveBeenCalledWith('ws-1', 'conv-1');
    expect(invalidateConversation).toHaveBeenCalledTimes(1);
    expect(invalidateConversation.mock.invocationCallOrder[0]).toBeGreaterThan(
      archiveSession.mock.invocationCallOrder[0],
    );

    const failing = registerWorkbench({
      host: {
        grants: { allowsSend: () => true },
        archiveSession: async () => {
          throw new Error('IO_ERROR');
        },
      },
      invalidateConversation,
    });
    invalidateConversation.mockClear();
    await expect(
      invoke(failing, 'session.archive', { workspaceId: 'ws-1', conversationId: 'conv-1' }),
    ).rejects.toThrow('IO_ERROR');
    expect(invalidateConversation).not.toHaveBeenCalled();
  });
});

describe('RemoteGrantStore 的写操作判定显式检查共享总开关', () => {
  const device = {
    deviceKey: 'a'.repeat(64),
    deviceName: 'Client',
    grantGeneration: 1,
    workspaces: ['ws-1'],
    canSend: true,
    canApprove: true,
  };

  it('共享关闭时即使设备仍在名单内也不允许发送与审批', () => {
    const grants = new RemoteGrantStore();
    grants.apply({ kind: 'grants', revision: 1, sharingEnabled: false, devices: [device] });
    expect(grants.allowsSend(device.deviceKey)).toBe(false);
    expect(grants.allowsApprove(device.deviceKey)).toBe(false);
  });

  it('共享开启时沿用设备级授权', () => {
    const grants = new RemoteGrantStore();
    grants.apply({ kind: 'grants', revision: 1, sharingEnabled: true, devices: [device] });
    expect(grants.allowsSend(device.deviceKey)).toBe(true);
    expect(grants.allowsApprove(device.deviceKey)).toBe(true);
  });
});

describe('原生草稿失败重试复用已创建的空会话', () => {
  const pending: PendingCreatedSession = { workspaceId: 'ws-1', conversationId: 'conv-1' };
  const withSessions = (items: Array<{ conversationId: string; messageCount: number }>) => ({
    workspaceId: 'ws-1',
    sessionsByWorkspace: {
      'ws-1': {
        items: items.map((item) => ({
          ...item,
          title: 't',
          lastActivityAt: 0,
          pinned: false,
          running: false,
          approvalCount: 0,
        })),
        page: 1,
        pages: 1,
        total: items.length,
      },
    },
  });

  it('同一工作区且尚未出现在列表时可以复用', () => {
    expect(reusableCreatedSession(withSessions([]), pending)).toEqual(pending);
  });

  it('列表中显示该会话仍无消息时可以复用', () => {
    expect(
      reusableCreatedSession(
        withSessions([{ conversationId: 'conv-1', messageCount: 0 }]),
        pending,
      ),
    ).toEqual(pending);
  });

  it('该会话已有消息或工作区不一致时不复用', () => {
    expect(
      reusableCreatedSession(
        withSessions([{ conversationId: 'conv-1', messageCount: 2 }]),
        pending,
      ),
    ).toBeUndefined();
    expect(
      reusableCreatedSession({ ...withSessions([]), workspaceId: 'ws-2' }, pending),
    ).toBeUndefined();
    expect(reusableCreatedSession(withSessions([]), undefined)).toBeUndefined();
  });

  it('附着失败时只在会话确定已不存在的情况下丢弃复用记录', () => {
    // 被更新的打开取代：没有错误码，保留记录。
    expect(keepCreatedSessionAfterAttachFailure(undefined)).toBe(true);
    // 断线、授权类与未知错误：保留记录，下次重试继续复用。
    for (const code of [
      'HOST_UNAVAILABLE',
      'TRANSPORT_CLOSED',
      'SERVICE_INVALIDATED',
      'FORBIDDEN',
      'UNAUTHENTICATED',
      'REMOTE_FAILED',
    ])
      expect(keepCreatedSessionAfterAttachFailure(code), code).toBe(true);
    // 会话在主机上已被删除：丢弃记录，改为新建。
    for (const code of ['SESSION_NOT_FOUND', 'NOT_FOUND', 'SESSION_DELETED'])
      expect(keepCreatedSessionAfterAttachFailure(code), code).toBe(false);
  });
});
