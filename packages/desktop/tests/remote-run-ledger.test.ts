import { expect, it, vi } from 'vitest';
import { RunLedger, type RunLedgerHost } from '../src/agent-host/session-kernel/run-ledger.js';
import type { Slot } from '../src/agent-host/session-kernel/types.js';
import { LIMITS } from '../src/shared/contracts.js';

it('本地终态回执占满全局额度时，远程准入不会清除本地幂等记录', async () => {
  const scope = { workspaceId: 'workspace', sessionId: 'session' };
  const slot = {
    scope,
    view: { installed: true, valid: true },
    handle: { isBusy: () => false, snapshot: () => ({}) },
  } as unknown as Slot;
  const ledger = new RunLedger(
    {
      dead: false,
      slot: () => slot,
      session: () => slot,
      counts: () => ({ runs: 0 }),
      runtimeChanged() {},
      inspectionChanged() {},
    },
    {
      workspaces: { get() {} },
      settings: { captureRedactor: () => String },
      notify: async () => {},
    } as unknown as RunLedgerHost,
  );
  const request = (id: number) => ({ ...scope, input: 'load', operationId: String(id) });
  const execute = vi.fn(async () => {});
  const first = await ledger.start(request(0), execute);
  await slot.running;
  for (let i = 1; i < LIMITS.operations; i++) {
    await ledger.start(request(i), execute);
    await slot.running;
  }
  const send = () =>
    ledger.start(request(-1), execute, { remote: { scope: 'remote', digest: 'sample' } });
  await expect(send()).rejects.toThrow('OPERATION_LIMIT');
  expect(ledger.size).toBe(LIMITS.operations);
  expect((await ledger.start(request(0), execute)).runId).toBe(first.runId);
  expect(execute).toHaveBeenCalledTimes(LIMITS.operations);
  await ledger.start(request(LIMITS.operations), execute);
  await slot.running;
  await expect(send()).resolves.toMatchObject({ operationId: '-1' });
  await slot.running;
});
