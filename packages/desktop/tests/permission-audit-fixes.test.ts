import type { ExternalSessionService } from '@kiturone/kapibala-host/internal';
import type { ViewExternalSnapshot } from '@kiturone/kapibala-host/view-model';
import { describe, expect, it, vi } from 'vitest';
import { RemoteGrantStore } from '../src/agent-host/remote/grants.js';
import { RemoteMethodTable } from '../src/agent-host/remote/host-endpoint.js';
import { RemoteService, type RemoteServiceHost } from '../src/agent-host/remote/service.js';
import type { Workspaces } from '../src/agent-host/workspaces.js';

function makeExternalSnapshot(overrides?: Partial<ViewExternalSnapshot>): ViewExternalSnapshot {
  return {
    session: {
      id: 'ext-1',
      harnessId: 'h-1',
      harnessName: 'Codex',
      transport: 'codex-app-server',
      workspaceRoot: '/repo/ws-1',
      title: 'Test',
      status: 'waiting_approval',
      canContinue: true,
      resumable: true,
      hasArchive: false,
      pendingApprovalCount: 1,
      createdAt: 1,
      updatedAt: 2,
    },
    sequence: 1,
    messages: [],
    approvals: [],
    notices: [],
    ...overrides,
  };
}

function createHarness(options?: {
  workspaces?: string[];
  canSend?: boolean;
  canApprove?: boolean;
  external?: Partial<ExternalSessionService>;
}) {
  const grants = new RemoteGrantStore();
  const deviceKey = 'b'.repeat(64);
  grants.apply({
    kind: 'grants',
    revision: 1,
    sharingEnabled: true,
    devices: [
      {
        deviceKey,
        deviceName: 'Remote',
        grantGeneration: 1,
        workspaces: options?.workspaces ?? ['ws-1'],
        canSend: options?.canSend ?? true,
        canApprove: options?.canApprove ?? true,
      },
    ],
  });

  const workspaces = {
    list: () => [{ id: 'ws-1', name: 'Workspace 1', root: '/repo/ws-1', trusted: true }],
    isShareable: (id: string) => id === 'ws-1',
    get: (id: string) => {
      if (id !== 'ws-1') throw new Error('WORKSPACE_NOT_FOUND');
      return { id: 'ws-1', name: 'Workspace 1', root: '/repo/ws-1', trusted: true };
    },
  } as unknown as Workspaces;

  const defaultExternal = {
    listHarnesses: vi.fn(() => ({
      harnesses: [{ id: 'h-1', name: 'Codex', transport: 'codex-app-server', enabled: true }],
    })),
    queryQuota: vi.fn(async () => ({ available: true })),
    openSession: vi.fn(async () => makeExternalSnapshot()),
    dispatchPrompt: vi.fn(async () => makeExternalSnapshot()),
    deleteSession: vi.fn(async () => true),
    getSnapshot: vi.fn(() => makeExternalSnapshot()),
    subscribeSession: vi.fn(() => () => {}),
    approveSession: vi.fn(async () => {}),
    ...options?.external,
  } as unknown as ExternalSessionService;

  const host = {
    workspaces,
    settings: {
      redact: (s: string) => s.replace(/sk-secret-token-1234/g, '[REDACTED]'),
      captureRedactor: () => (s: string) => s.replace(/sk-secret-token-1234/g, '[REDACTED]'),
    },
    kernel: {},
    grants,
    history: { invalidateCursors: () => {} },
    external: defaultExternal,
    generation: () => ({ hostInstanceId: 'host-1', controlEpoch: 1 }),
    logger: undefined,
    emit: () => true,
  } as unknown as RemoteServiceHost;

  const service = new RemoteService(host);
  const table = new RemoteMethodTable();
  service.register(table);

  const call = async (method: string, params: unknown, grantGeneration = 1) => {
    const handler = table.get(method);
    if (!handler) throw new Error(`UNKNOWN_METHOD:${method}`);
    return await handler({
      generation: { hostInstanceId: 'host-1', controlEpoch: 1 },
      connection: {
        connectionId: 'conn-1',
        deviceKey,
        deviceName: 'Remote',
        grantGeneration,
        transport: 'lan',
      },
      params,
    });
  };

  return { grants, deviceKey, external: defaultExternal, call };
}

describe('v0.1.13 权限审查修复回归', () => {
  it('external.open 在异步 openSession 期间被撤权后拒绝派发首轮 prompt 并清理会话', async () => {
    const callbacks: { revoke?: () => void } = {};
    const openSession = vi.fn(async () => {
      callbacks.revoke?.();
      return makeExternalSnapshot();
    });
    const dispatchPrompt = vi.fn(async () => makeExternalSnapshot());
    const deleteSession = vi.fn(async () => true);

    const { grants, deviceKey, call } = createHarness({
      external: { openSession, dispatchPrompt, deleteSession },
    });
    callbacks.revoke = () => {
      grants.apply({
        kind: 'grants',
        revision: 2,
        sharingEnabled: true,
        devices: [
          {
            deviceKey,
            deviceName: 'Remote',
            grantGeneration: 2,
            workspaces: ['ws-1'],
            canSend: false,
            canApprove: false,
          },
        ],
      });
    };

    await expect(
      call('external.open', { workspaceId: 'ws-1', harnessId: 'h-1', prompt: 'run command' }),
    ).rejects.toThrow('UNAUTHENTICATED');
    expect(dispatchPrompt).not.toHaveBeenCalled();
    expect(deleteSession).toHaveBeenCalledWith('ext-1', '/repo/ws-1');
  });

  it('external.approve 当审批目标被脱敏或截断时拒绝远程批准，但允许远程取消', async () => {
    const approveSession = vi.fn(async () => {});
    const obscuredSnapshot = makeExternalSnapshot({
      approvals: [
        {
          approvalId: 'apr-1',
          sessionId: 'ext-1',
          toolCallId: 'tc-1',
          toolTitle: 'Shell',
          target: 'curl -H "Authorization: sk-secret-token-1234" https://example.com',
          options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
          expiresAt: Date.now() + 60_000,
        },
      ],
    });
    const { call } = createHarness({
      external: {
        getSnapshot: vi.fn(() => obscuredSnapshot),
        approveSession,
      },
    });

    const attached = (await call('external.attach', {
      workspaceId: 'ws-1',
      sessionId: 'ext-1',
    })) as { subscriptionId: string };

    await expect(
      call('external.approve', {
        subscriptionId: attached.subscriptionId,
        approvalId: 'apr-1',
        optionId: 'allow',
      }),
    ).rejects.toThrow('FORBIDDEN');
    expect(approveSession).not.toHaveBeenCalled();

    // 远程取消（拒绝执行）始终允许
    await expect(
      call('external.approve', {
        subscriptionId: attached.subscriptionId,
        approvalId: 'apr-1',
        cancel: true,
      }),
    ).resolves.toEqual({ settled: true });
    expect(approveSession).toHaveBeenCalledTimes(1);
  });

  it('无授权工作区的设备调用 harness.list 返回空列表、调用 external.quota 返回 FORBIDDEN', async () => {
    const queryQuota = vi.fn(async () => ({
      harnessId: 'h-1',
      status: 'unavailable' as const,
      fetchedAt: Date.now(),
    })) as unknown as ExternalSessionService['queryQuota'];
    const { call } = createHarness({
      workspaces: [],
      canSend: false,
      canApprove: false,
      external: { queryQuota },
    });

    await expect(call('harness.list', {})).resolves.toEqual({ harnesses: [] });
    await expect(call('external.quota', { harnessId: 'h-1' })).rejects.toThrow('FORBIDDEN');
    expect(queryQuota).not.toHaveBeenCalled();
  });
});
