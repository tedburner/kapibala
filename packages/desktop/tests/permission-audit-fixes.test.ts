import type { ExternalSessionService } from '@kiturone/kapibala-host/internal';
import type { ViewExternalSnapshot } from '@kiturone/kapibala-host/view-model';
import { describe, expect, it, vi } from 'vitest';
import { RemoteGrantStore } from '../src/agent-host/remote/grants.js';
import { RemoteMethodTable } from '../src/agent-host/remote/host-endpoint.js';
import { RemoteService, type RemoteServiceHost } from '../src/agent-host/remote/service.js';
import type { Workspaces } from '../src/agent-host/workspaces.js';
import { OperationLedger } from '../src/daemon/operation-ledger.js';
import { TimelineSubscriptionHub } from '../src/daemon/timeline/hub.js';
import { StatefulBlockRedactor } from '../src/daemon/timeline/redactor.js';
import { TimelineStore } from '../src/daemon/timeline/store.js';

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

  it('预脱敏包含 [REDACTED] 的外部审批仍禁止远程放行', async () => {
    const approveSession = vi.fn(async () => {});
    const preRedactedSnapshot = makeExternalSnapshot({
      approvals: [
        {
          approvalId: 'apr-redacted',
          sessionId: 'ext-1',
          toolCallId: 'tc-2',
          toolTitle: 'Run command',
          target: 'curl -H "Authorization: [REDACTED]" https://api.example.com',
          options: [{ optionId: 'allow', label: '允许', kind: 'allow_once' }],
          expiresAt: Date.now() + 60_000,
        },
      ],
    });
    const { call } = createHarness({
      external: {
        getSnapshot: vi.fn(() => preRedactedSnapshot),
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
        approvalId: 'apr-redacted',
        optionId: 'allow',
      }),
    ).rejects.toThrow('FORBIDDEN');
    expect(approveSession).not.toHaveBeenCalled();
  });

  it('OperationLedger.settle 终态不可变，重复结算不覆盖原结果且不留脏字段', () => {
    const ledger = new OperationLedger();
    const { receipt } = ledger.register({
      subject: 'dev-1',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      epoch: 1,
      method: 'approval.reply',
      operationId: 'op-1',
      params: { choice: 'allow_once' },
    });
    const first = ledger.settle(receipt.key, { status: 'completed', result: { settled: true } });
    expect(first?.status).toBe('completed');
    const second = ledger.settle(receipt.key, { status: 'failed', errorCode: 'LATE_ERROR' });
    expect(second?.status).toBe('completed');
    expect(second?.errorCode).toBeUndefined();
    expect(second?.result).toEqual({ settled: true });
  });

  it('StatefulBlockRedactor 终态不吞掉非私钥 -----BEGIN CERTIFICATE----- 文本', () => {
    const redactor = new StatefulBlockRedactor();
    const cert = '示例证书:\n-----BEGIN CERTIFICATE-----\nMIIBIjANBgkq\n-----END CERTIFICATE-----';
    const out = redactor.projectItem({
      sessionId: 'sess-1',
      epoch: 1,
      seq: 1,
      itemIndex: 0,
      turnId: 't1',
      messageId: 'm1',
      blockId: 'b1',
      kind: 'assistant_delta',
      text: cert,
      terminal: true,
      createdAt: 1,
    });
    expect(out.text).toContain('-----BEGIN CERTIFICATE-----');
    expect(out.text).toContain('-----END CERTIFICATE-----');
  });

  it('TimelineSubscriptionHub 抑制 readonly 推送并在 epoch_changed 时重置暂停水位', () => {
    const store = new TimelineStore();
    const hub = new TimelineSubscriptionHub(store, { highWaterMark: 10, lowWaterMark: 5 });
    const events: Array<{ method: string; params: unknown }> = [];
    let buffered = 100;
    const peer = {
      peerId: 'p1',
      bufferedBytes: () => buffered,
      canAccept: () => buffered === 0,
      onDrain: () => () => {},
      emit: (method: string, _sub: string, _seq: number | null, params: unknown) => {
        events.push({ method, params });
      },
    };
    // readonly 订阅不接收实时 delta
    const roSub = hub.subscribe({
      sessionId: 'sess-ro',
      subject: 'dev-1',
      projectionId: 'p1',
      mode: 'readonly',
      peer,
    });
    const commit1 = store.commit('sess-ro', [
      {
        sessionId: 'sess-ro',
        epoch: 1,
        turnId: 't1',
        kind: 'assistant_delta',
        text: 'hello',
        createdAt: 1,
      },
    ]);
    hub.publishCommit({ sessionId: 'sess-ro', ...commit1 });
    expect(events.filter((e) => e.method === 'timeline.delta')).toHaveLength(0);
    // resume 后升级为 live
    expect(
      hub.resume({ subscriptionId: roSub.subscriptionId, epoch: 1, throughSeq: 1 }).status,
    ).toBe('live');

    // paused 后 epoch_changed 重置 pausedLatestSeq，不发旧代未来水位
    hub.subscribe({
      sessionId: 'sess-ep',
      subject: 'dev-1',
      projectionId: 'p1',
      peer,
    });
    for (let i = 0; i < 5; i++) {
      const c = store.commit('sess-ep', [
        {
          sessionId: 'sess-ep',
          epoch: 1,
          turnId: 't1',
          kind: 'assistant_delta',
          text: `msg-${i}`,
          createdAt: i + 1,
        },
      ]);
      hub.publishCommit({ sessionId: 'sess-ep', ...c });
    }
    store.bumpEpoch('sess-ep');
    hub.invalidateSession('sess-ep', 'epoch_changed');
    buffered = 0;
    hub.checkPausedRecoveries();
    expect(events.filter((e) => e.method === 'timeline.resyncRequired')).toHaveLength(0);
    hub.close();
  });
});
