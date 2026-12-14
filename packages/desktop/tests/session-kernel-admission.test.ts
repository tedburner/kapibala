import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSession } from '@kiturone/kapibala';
import type { ManagedHostSession, ManagedSessionOptions } from '@kiturone/kapibala-host/host';
import { createPresentation } from '@kiturone/kapibala-host/view-model';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopSessionKernel } from '../src/agent-host/session-kernel/session-kernel.js';
import type { SessionKernelHost } from '../src/agent-host/session-kernel/session-kernel.js';
import { REMOTE_SLOT_IDLE_MS, type Slot } from '../src/agent-host/session-kernel/types.js';
import { Workspaces } from '../src/agent-host/workspaces.js';
import { LIMITS, type RunReceipt } from '../src/shared/contracts.js';

const homes: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

/** 只装配内核路径会触碰的句柄表面；dispose 可按用例注入失败。 */
function fakeHandle(conversationId: string) {
  const state = createPresentation({ conversationId, branchId: 'main', viewEpoch: 1 });
  const dispose = vi.fn(async () => {});
  const run = vi.fn<ManagedHostSession['run']>(async () => {});
  const handle = {
    conversationId,
    session: {} as AgentSession,
    run,
    runSkill: vi.fn(async () => {}),
    runWithReferences: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    dispose,
    isBusy: (): boolean => false,
    configure: async () => {},
    snapshot: () => state,
    subscribeEvents: () => () => {},
    configuration: () => ({
      profileId: 'fixture',
      role: 'default' as const,
      mode: 'Approval' as const,
    }),
    status: () => ({ phase: 'idle' as const }),
    subscribeInspection: () => () => {},
    watches: () => [],
    subscribeWatches: () => () => {},
    worktree: () => undefined,
  } as unknown as ManagedHostSession;
  return { handle, dispose, run };
}

function harness(assemble?: (options: ManagedSessionOptions) => Promise<ManagedHostSession>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-kernel-admission-'));
  homes.push(home);
  const workspaces = new Workspaces(home);
  const workspace = workspaces.openDefault();
  workspaces.confirm(workspace.id, workspace.trustToken, true);
  const notices: { type: string; runId?: string; approvalId?: string }[] = [];
  const host = {
    workspaces,
    settings: { captureRedactor: () => (text: string) => text },
    terminals: { closeBySession: async () => {} },
    notify: async (event: { type: string; runId?: string; approvalId?: string }) => {
      notices.push(event);
    },
  } as unknown as SessionKernelHost;
  const handles: ReturnType<typeof fakeHandle>[] = [];
  const attempts: ManagedSessionOptions[] = [];
  const kernel = new DesktopSessionKernel(
    host,
    assemble ??
      (async (options) => {
        attempts.push(options);
        const created = fakeHandle(options.conversationId ?? `fresh-${attempts.length}`);
        handles.push(created);
        return created.handle;
      }),
  );
  return { kernel, workspace, handles, attempts, notices };
}

const receipt = (
  slot: { scope: { workspaceId: string; sessionId: string } },
  phase: RunReceipt['phase'],
): RunReceipt => ({
  ...slot.scope,
  runId: randomUUID(),
  operationId: randomUUID(),
  phase,
  startedAt: Date.now(),
});

/** 像页面一样安装本地视图：等快照分片投递完成后按同一水位确认安装。 */
async function installView(kernel: DesktopSessionKernel, slot: Slot): Promise<void> {
  kernel.views.subscribe(slot, 'view-1');
  await vi.waitFor(() => expect(slot.view?.posted).toBe(true));
  kernel.views.install(slot, {
    ...slot.scope,
    subscriptionId: 'view-1',
    snapshotId: slot.view!.snapshotId,
    sequence: slot.view!.sequence,
  });
}

/** 冲掉计时回调之后的连续 await，让关闭链路跑到登记删除。 */
async function flush(): Promise<void> {
  for (let index = 0; index < 20; index++) await Promise.resolve();
}

describe('DesktopSessionKernel 统一准入、所有权与回收', () => {
  it('同一会话并发打开只装配一次，后到者（含远程来源）复用同一槽位', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { kernel, workspace, attempts } = harness(async (options) => {
      attempts.push(options);
      await gate;
      return fakeHandle(options.conversationId ?? 'fresh').handle;
    });
    const local = kernel.open(workspace.id, 'conv-1');
    const remote = kernel.open(workspace.id, 'conv-1', undefined, undefined, 'remote');
    const again = kernel.open(workspace.id, 'conv-1');
    release();
    const [first, second, third] = await Promise.all([local, remote, again]);
    expect(attempts).toHaveLength(1);
    expect(second.sessionId).toBe(first.sessionId);
    expect(third.sessionId).toBe(first.sessionId);
    expect(kernel.counts().sessions).toBe(1);
  });

  it('预占随打开落定归还：装配失败后同一会话可以重新打开', async () => {
    let fail = true;
    const { kernel, workspace, attempts } = harness(async (options) => {
      attempts.push(options);
      if (fail) throw new Error('ASSEMBLE_FAILED');
      return fakeHandle(options.conversationId ?? 'fresh').handle;
    });
    const settled = await Promise.allSettled([
      kernel.open(workspace.id, 'conv-1'),
      kernel.open(workspace.id, 'conv-1'),
    ]);
    expect(settled.map((item) => item.status)).toEqual(['rejected', 'rejected']);
    expect(kernel.counts().sessions).toBe(0);
    fail = false;
    const opened = await kernel.open(workspace.id, 'conv-1');
    expect(attempts).toHaveLength(2);
    expect(kernel.counts().sessions).toBe(1);
    expect(kernel.findSlot(workspace.id, 'conv-1')?.scope.sessionId).toBe(opened.sessionId);
  });

  it('在途打开占用名额：同键复用不占新名额，超出上限的新建被拒', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { kernel, workspace, attempts } = harness(async (options) => {
      attempts.push(options);
      await gate;
      return fakeHandle(options.conversationId ?? `fresh-${attempts.length}`).handle;
    });
    const inflight = [kernel.open(workspace.id, 'conv-shared')];
    for (let index = 1; index < LIMITS.sessions; index++) inflight.push(kernel.open(workspace.id));
    const reused = kernel.open(workspace.id, 'conv-shared');
    await expect(kernel.open(workspace.id)).rejects.toThrow('SESSION_LIMIT');
    release();
    const opened = await Promise.all([...inflight, reused]);
    expect(attempts).toHaveLength(LIMITS.sessions);
    expect(opened.at(-1)?.sessionId).toBe(opened[0]?.sessionId);
    expect(kernel.counts().sessions).toBe(LIMITS.sessions);
    await expect(kernel.open(workspace.id, 'conv-late')).rejects.toThrow('SESSION_LIMIT');
  });

  it('远程独占上限包含在途打开，同会话复用预占', async () => {
    const { kernel, workspace } = harness();
    const open = (id: string) => kernel.open(workspace.id, id, undefined, undefined, 'remote');
    const pending = Promise.all([open('a'), open('b'), open('a')]);
    await expect(open('c')).rejects.toThrow('SESSION_LIMIT');
    const [a, , same] = await pending;
    expect(a.sessionId).toBe(same.sessionId);
  });

  it('远程回执按范围和参数查重，独立淘汰最早终态记录', async () => {
    const { kernel, workspace } = harness();
    const opened = await kernel.open(workspace.id, 'a');
    for (let i = 0; i < 257; i++) {
      const slot = kernel.findSlot(workspace.id, 'a')!;
      await kernel.runs.start(
        {
          workspaceId: workspace.id,
          sessionId: opened.sessionId,
          input: 'test',
          operationId: randomUUID(),
        },
        undefined,
        { requireLocalView: false, remote: { scope: String(i), digest: 'same' } },
      );
      await slot.running;
    }
    expect(kernel.runs.size).toBe(256);
    expect(kernel.runs.findRemote('0')).toBeUndefined();
    expect(kernel.runs.findRemote('1', 'same')?.phase).toBe('idle');
    expect(() => kernel.runs.findRemote('1', 'different')).toThrow('OPERATION_CONFLICT');
  });

  it('本地打开撞上限时回收空闲的远程独占槽位；运行中的不回收，远程打开满额直接拒绝', async () => {
    const { kernel, workspace, handles } = harness();
    for (let index = 0; index < LIMITS.sessions; index++)
      await kernel.open(
        workspace.id,
        `conv-${index}`,
        undefined,
        undefined,
        index < 2 ? 'remote' : 'local',
      );
    await expect(
      kernel.open(workspace.id, 'conv-remote', undefined, undefined, 'remote'),
    ).rejects.toThrow('SESSION_LIMIT');
    const busy = kernel.findSlot(workspace.id, 'conv-0')!;
    busy.run = receipt(busy, 'running');
    const local = await kernel.open(workspace.id, 'conv-local');
    expect(local.sessionId).not.toBe(busy.scope.sessionId);
    expect(handles.filter((item) => item.dispose.mock.calls.length > 0)).toHaveLength(1);
    expect(kernel.counts().sessions).toBe(LIMITS.sessions);
    expect(kernel.findSlot(workspace.id, 'conv-0')).toBe(busy);
    expect(kernel.findSlot(workspace.id, 'conv-local')).toBeDefined();
  });

  it('回收清理失败时名额不归还且本次打开失败；失败槽位保留登记，其它空闲槽位仍可回收', async () => {
    const { kernel, workspace, handles } = harness();
    for (let index = 0; index < LIMITS.sessions; index++)
      await kernel.open(
        workspace.id,
        `conv-${index}`,
        undefined,
        undefined,
        index < 2 ? 'remote' : 'local',
      );
    handles[0]!.dispose.mockRejectedValueOnce(new Error('cleanup-failed'));
    await expect(kernel.open(workspace.id, 'conv-local')).rejects.toThrow('cleanup-failed');
    const failed = kernel.findSlot(workspace.id, 'conv-0')!;
    expect(failed.cleanupFailed).toBe(true);
    expect(kernel.counts().sessions).toBe(LIMITS.sessions);
    await expect(kernel.open(workspace.id, 'conv-0')).rejects.toThrow('SESSION_CLEANUP_FAILED');
    const local = await kernel.open(workspace.id, 'conv-local');
    expect(local.sessionId).not.toBe(failed.scope.sessionId);
    expect(kernel.findSlot(workspace.id, 'conv-1')).toBeUndefined();
    expect(kernel.counts().sessions).toBe(LIMITS.sessions);
  });

  it('关闭失败保留登记：名额不归还、不通报释放、同一会话再打开被拒，重试关闭后才释放', async () => {
    const { kernel, workspace, handles } = harness();
    const opened = await kernel.open(workspace.id, 'conv-1', undefined, undefined, 'remote');
    const slot = kernel.findSlot(workspace.id, 'conv-1')!;
    const seen: (string | undefined)[] = [];
    kernel.watch(workspace.id, 'conv-1', (current) => seen.push(current?.scope.sessionId));
    handles[0]!.dispose.mockRejectedValueOnce(new Error('cleanup-failed'));
    await expect(kernel.close(slot)).rejects.toThrow('cleanup-failed');
    expect(seen).toEqual([]);
    expect(kernel.counts().sessions).toBe(1);
    await expect(kernel.open(workspace.id, 'conv-1')).rejects.toThrow('SESSION_CLEANUP_FAILED');
    await expect(
      kernel.runs.start(
        {
          workspaceId: workspace.id,
          sessionId: opened.sessionId,
          operationId: randomUUID(),
          input: 'x',
        },
        (handle) => handle.run('x'),
      ),
    ).rejects.toThrow('SESSION_CLEANUP_FAILED');
    await kernel.close(slot);
    expect(seen).toEqual([undefined]);
    expect(kernel.counts().sessions).toBe(0);
  });

  it('远程独占会话连续空闲 60 秒回收；本地打开原子接管、取消计时并沿用原槽位', async () => {
    vi.useFakeTimers();
    const { kernel, workspace, handles } = harness();
    const first = await kernel.open(workspace.id, 'conv-a', undefined, undefined, 'remote');
    await kernel.open(workspace.id, 'conv-b', undefined, undefined, 'remote');
    const slot = kernel.findSlot(workspace.id, 'conv-a')!;
    expect(slot.remoteOnly).toBe(true);
    expect(slot.reclaim).toBeDefined();
    const taken = await kernel.open(workspace.id, 'conv-a');
    expect(taken.sessionId).toBe(first.sessionId);
    expect(slot.remoteOnly).toBeUndefined();
    expect(slot.reclaim).toBeUndefined();

    await vi.advanceTimersByTimeAsync(REMOTE_SLOT_IDLE_MS - 1);
    expect(handles.some((item) => item.dispose.mock.calls.length > 0)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(kernel.findSlot(workspace.id, 'conv-b')).toBeUndefined();
    expect(kernel.findSlot(workspace.id, 'conv-a')).toBe(slot);
    expect(handles[1]!.dispose).toHaveBeenCalledOnce();
    expect(handles[0]!.dispose).not.toHaveBeenCalled();
  });

  it('运行中或待审批的远程独占会话不计时，活动结束才重新开始 60 秒', async () => {
    vi.useFakeTimers();
    const { kernel, workspace, handles, notices } = harness();
    const opened = await kernel.open(workspace.id, 'conv-c', undefined, undefined, 'remote');
    const slot = kernel.findSlot(workspace.id, 'conv-c')!;
    slot.run = receipt(slot, 'running');
    kernel.runtimeChanged();
    expect(slot.reclaim).toBeUndefined();
    await vi.advanceTimersByTimeAsync(REMOTE_SLOT_IDLE_MS + 1_000);
    expect(handles[0]!.dispose).not.toHaveBeenCalled();

    slot.run = { ...receipt(slot, 'idle'), settledAt: Date.now() };
    kernel.runtimeChanged();
    const pending = kernel.interactions.approve(slot, {
      toolName: 'write_file',
      capabilities: [],
      input: { path: 'proof.txt' },
      rootDir: workspace.root,
      sessionAllowed: false,
    });
    expect(slot.reclaim).toBeUndefined();
    // 只推进到回收线之后、审批超时（120 秒）之前：待审批期间不得回收。
    await vi.advanceTimersByTimeAsync(REMOTE_SLOT_IDLE_MS + 1_000);
    expect(handles[0]!.dispose).not.toHaveBeenCalled();
    // 审批身份只出现在主机下发的通知里：与本地页面和远程端走同一条结算入口。
    const requested = notices.find((event) => event.type === 'approval.requested');
    kernel.interactions.settleApproval(slot, {
      workspaceId: workspace.id,
      sessionId: opened.sessionId,
      runId: String(requested?.runId),
      approvalId: String(requested?.approvalId),
      choice: 'deny_once',
    });
    await expect(pending).resolves.toBe('deny_once');
    expect(slot.reclaim).toBeDefined();
    await vi.advanceTimersByTimeAsync(REMOTE_SLOT_IDLE_MS);
    await flush();
    expect(handles[0]!.dispose).toHaveBeenCalledOnce();
    expect(kernel.counts().sessions).toBe(0);
  });

  it('观察订阅与回执都不随槽位生命周期结束', async () => {
    const { kernel, workspace, handles } = harness();
    const opened = await kernel.open(workspace.id, 'conv-1');
    const slot = kernel.findSlot(workspace.id, 'conv-1')!;
    const seen: (string | undefined)[] = [];
    kernel.watch(workspace.id, 'conv-1', (current) => seen.push(current?.scope.sessionId));
    const request = {
      workspaceId: workspace.id,
      sessionId: opened.sessionId,
      operationId: randomUUID(),
      input: 'hello',
    };
    await installView(kernel, slot);
    const first = await kernel.runs.start(request);
    await slot.running;
    await kernel.close(slot);
    expect(seen).toEqual([undefined]);
    // 槽位已回收：回执仍在，同一操作的重放返回原结果，而不是被当成新发送。
    const replay = await kernel.runs.start(request);
    expect(replay.runId).toBe(first.runId);
    expect(handles[0]!.run).toHaveBeenCalledOnce();
    await expect(kernel.runs.start({ ...request, input: 'different' })).rejects.toThrow(
      'OPERATION_CONFLICT',
    );
    // 观察登记也仍在：会话重新打开时收到新槽位。
    const again = await kernel.open(workspace.id, 'conv-1');
    expect(seen.at(-1)).toBe(again.sessionId);
    expect(again.sessionId).not.toBe(opened.sessionId);
  });
});
