type WriteMethod = 'external.prompt' | 'approval.reply' | 'external.approve';
type Request = (method: WriteMethod | 'operation.get', params: unknown) => Promise<unknown>;

/** 一个会话同类写操作只保留在途标识。丢回执后下次操作只查询，结果未知须提示用户核实，不自动重发。 */
export async function writeWithReceipt(
  pending: Map<string, string>,
  key: string,
  method: WriteMethod,
  params: { subscriptionId: string; [k: string]: unknown },
  createId: () => string,
  request: Request,
) {
  const previous = pending.get(key);
  const operationId = previous ?? createId();
  pending.set(key, operationId);
  const clear = () => {
    if (pending.get(key) === operationId) pending.delete(key);
  };
  try {
    if (previous) {
      const result = (await request('operation.get', {
        subscriptionId: params.subscriptionId,
        operationId,
      })) as { status?: string };
      if (pending.get(key) !== operationId) throw new Error('SERVICE_INVALIDATED');
      clear();
      if (result?.status !== 'accepted') throw new Error('OPERATION_UNKNOWN');
      return { recovered: true as const };
    }
    const result = await request(method, { ...params, operationId });
    clear();
    return { recovered: false as const, result };
  } catch (error) {
    if (
      error instanceof Error &&
      [
        'FORBIDDEN',
        'INVALID_REQUEST',
        'APPROVAL_EXPIRED',
        'APPROVAL_NOT_FOUND',
        'SUBSCRIPTION_UNKNOWN',
        'OPERATION_FAILED',
      ].includes(error.message)
    )
      clear();
    throw error;
  }
}

/** 审批号由调用端按主机、工作区、会话和审批项隔离。换线后只用新订阅查询原操作。 */
export async function replyWithReceipt(
  pending: Map<string, string>,
  key: string,
  params: { subscriptionId: string; approvalId: string; runId: string; choice: string },
  createId: () => string,
  request: Request,
): Promise<void> {
  await writeWithReceipt(pending, key, 'approval.reply', params, createId, request);
}
