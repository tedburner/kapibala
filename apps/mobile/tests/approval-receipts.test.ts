import { expect, it, vi } from 'vitest';
import { replyWithReceipt } from '../src/session-refresh';

it.each(['accepted', 'unknown'])(
  '移动端审批丢失回执，重新附着后只按原标识查到 %s',
  async (status) => {
    const pending = new Map<string, string>();
    const operationId = '2e69989a-6a53-4a97-b7aa-055c0dae4345';
    const createId = vi.fn(() => operationId);
    const request = vi.fn(async (method: string, _params: unknown) => {
      if (method === 'operation.get') return { status };
      throw new Error('TRANSPORT_CLOSED');
    });
    const approvalId = 'ab9b5c5b-d9a1-486d-a5e8-1b1946473eb4';
    const key = JSON.stringify(['host', 'ws', 'conv', 'run', approvalId]);
    const first = {
      subscriptionId: '281f5a06-2c19-4f1a-8ad6-728099f741f6',
      runId: 'run',
      approvalId,
      choice: 'allow_once' as const,
    };
    await expect(replyWithReceipt(pending, key, first, createId, request)).rejects.toThrow(
      'TRANSPORT_CLOSED',
    );
    expect(pending.get(key)).toBe(operationId);
    const next = { ...first, subscriptionId: '67416ce9-536a-4e51-a720-d825984a410b' };
    const recovery = replyWithReceipt(pending, key, next, createId, request);
    if (status === 'accepted') {
      await expect(recovery).resolves.toBeUndefined();
      expect(pending.has(key)).toBe(false);
    } else {
      await expect(recovery).rejects.toThrow('OPERATION_UNKNOWN');
    }
    expect(createId).toHaveBeenCalledTimes(1);
    expect(request.mock.calls).toEqual([
      ['approval.reply', { ...first, operationId }],
      ['operation.get', { subscriptionId: next.subscriptionId, operationId }],
    ]);
  },
);
