import { randomUUID } from 'node:crypto';
import type { ManagedHostSession } from '@kiturone/kapibala-host/host';
import type { TurnModelBinding } from '@kiturone/kapibala-host/internal';
import { expect, it, vi } from 'vitest';
import {
  RunLedger,
  type RunLedgerHost,
  type RunLedgerKernel,
} from '../src/agent-host/session-kernel/run-ledger.js';
import type { Slot } from '../src/agent-host/session-kernel/types.js';

/** 运行选项的内部形状视图：单轮绑定经内部字段转交，公开选项类型不收录它。 */
type RunOptions = Record<string, unknown> & { turnModelBinding?: TurnModelBinding };

/** 只装配启动路径用到的槽位表面：句柄是记录调用的假对象，不触碰真实会话。 */
function harness() {
  const run = vi.fn<ManagedHostSession['run']>(async () => {});
  const slot = {
    scope: { workspaceId: 'ws', sessionId: 'slot' },
    handle: {
      run,
      isBusy: () => false,
      cancel: async () => {},
      snapshot: () => ({ operation: undefined }),
    } as unknown as ManagedHostSession,
    view: {
      id: 'view',
      unsubscribe() {},
      snapshotId: 'snap',
      sequence: 1,
      posted: true,
      valid: true,
      installed: true,
      buffer: [],
      bytes: 0,
    },
    redact: (text: string) => text,
    inspectionRevision: 0,
  } as unknown as Slot;
  const kernel: RunLedgerKernel = {
    dead: false,
    slot: () => slot,
    session: () => slot,
    counts: () => ({ runs: 0 }),
    runtimeChanged() {},
    inspectionChanged() {},
  };
  const host: RunLedgerHost = {
    workspaces: { get: () => ({}) } as unknown as RunLedgerHost['workspaces'],
    settings: {
      captureRedactor: () => (text: string) => text,
    } as unknown as RunLedgerHost['settings'],
    notify: async () => {},
  };
  return { slot, run, ledger: new RunLedger(kernel, host) };
}

const binding = (profileId: string, secret: string): TurnModelBinding => ({
  profile: { id: profileId, name: profileId } as TurnModelBinding['profile'],
  provider: {
    name: 'fixture',
    apiKey: secret,
    create: async function* () {},
    assembleToolResults: () => [],
  } as unknown as TurnModelBinding['provider'],
});

const request = (operationId: string, turnModelBinding?: TurnModelBinding) => ({
  workspaceId: 'ws',
  sessionId: 'slot',
  operationId,
  input: 'hello',
  ...(turnModelBinding ? { turnModelBinding } : {}),
});

it('单轮绑定经内部字段交给受管会话；未携带时不产生多余字段', async () => {
  const { slot, run, ledger } = harness();
  const first = binding('turn-override', 'sk-live-secret-0001');
  await ledger.start(request(randomUUID(), first));
  await slot.running;
  expect(run).toHaveBeenCalledOnce();
  expect((run.mock.calls[0]![2] as RunOptions | undefined)?.turnModelBinding).toBe(first);

  await ledger.start(request(randomUUID()));
  await slot.running;
  const plain = run.mock.calls[1]![2] as RunOptions;
  expect(Object.hasOwn(plain, 'turnModelBinding')).toBe(false);
  expect(JSON.stringify(plain)).not.toContain('turnModelBinding');
});

it('幂等摘要只取模型 ID：换 Provider 实例的重放返回原回执，换模型才是内容冲突', async () => {
  const { slot, run, ledger } = harness();
  const operationId = randomUUID();
  const first = await ledger.start(
    request(operationId, binding('turn-override', 'sk-live-secret-0001')),
  );
  await slot.running;
  // 同一操作换用密钥不同的 Provider 实例：模型未变，属于同一操作的重放。
  const replay = await ledger.start(
    request(operationId, binding('turn-override', 'sk-live-secret-0002')),
  );
  expect(replay.runId).toBe(first.runId);
  expect(run).toHaveBeenCalledOnce();
  await expect(
    ledger.start(request(operationId, binding('turn-other', 'sk-live-secret-0001'))),
  ).rejects.toThrow('OPERATION_CONFLICT');
  expect(run).toHaveBeenCalledOnce();
});
