import { REMOTE_METHODS } from '@kiturone/kapibala-protocol/remote';
import { type DaemonConnection, NormalizedTransportError, type TrackedOperation } from './types.js';

const MAX_SETTLED_OPERATIONS = 256;

/**
 * 客户端写入操作幂等追踪器：管理 `inflight` / `accepted` / `completed` / `uncertain` / `failed` 状态，
 * 并在重连后经 `operation.get` 核对 ACK 丢失的操作，绝不静默重发。
 */
export class OperationTracker {
  private readonly operations = new Map<string, TrackedOperation>();

  snapshot(): TrackedOperation[] {
    return [...this.operations.values()];
  }

  clear(): void {
    this.operations.clear();
  }

  hasInflight(): boolean {
    for (const op of this.operations.values()) {
      if (op.status === 'inflight') return true;
    }
    return false;
  }

  begin(input: {
    readonly operationId: string;
    readonly method: string;
    readonly sessionId?: string;
  }): TrackedOperation {
    const record: TrackedOperation = {
      operationId: input.operationId,
      method: input.method,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      status: 'inflight',
      createdAt: Date.now(),
    };
    this.operations.set(input.operationId, record);
    this.pruneSettled();
    return record;
  }

  markCompleted(record: TrackedOperation): void {
    this.operations.set(record.operationId, { ...record, status: 'completed' });
    this.pruneSettled();
  }

  markError(record: TrackedOperation, error: unknown): void {
    const code = error instanceof NormalizedTransportError ? error.code : undefined;
    const msg = error instanceof Error ? error.message : '';
    if (
      code === 'transport_closed' ||
      code === 'dial_timeout' ||
      code === 'network_unreachable' ||
      msg === 'HOST_UNAVAILABLE' ||
      msg === 'SERVICE_INVALIDATED' ||
      msg === 'TRANSPORT_CLOSED'
    ) {
      this.operations.set(record.operationId, {
        ...record,
        status: 'uncertain',
        errorCode: code ?? (msg || 'transport_closed'),
      });
    } else {
      this.operations.set(record.operationId, {
        ...record,
        status: 'failed',
        errorCode: msg || 'OPERATION_FAILED',
      });
    }
    this.pruneSettled();
  }

  async reconcileUncertain(
    conn: DaemonConnection,
    isCurrent: () => boolean,
    restoreSubscription:
      | ((conn: DaemonConnection, op: TrackedOperation) => Promise<string | undefined>)
      | undefined,
    onChanged: () => void,
  ): Promise<void> {
    for (const [operationId, op] of [...this.operations.entries()]) {
      if (op.status !== 'uncertain') continue;
      if (!isCurrent()) return;
      try {
        const subscriptionId = await restoreSubscription?.(conn, op);
        if (!isCurrent()) return;
        if (!subscriptionId) continue;
        const res = (await conn.request(REMOTE_METHODS.operationGet, {
          subscriptionId,
          operationId,
        })) as { readonly status?: string };
        if (!isCurrent()) return;
        if (res?.status === 'completed' || res?.status === 'accepted') {
          this.operations.set(operationId, {
            ...op,
            status: res.status === 'completed' ? 'completed' : 'accepted',
          });
          onChanged();
        }
      } catch {
        // 未知或已淘汰继续维持 `uncertain`（结果待确认），严禁静默重发。
      }
    }
  }

  private pruneSettled(): void {
    if (this.operations.size <= MAX_SETTLED_OPERATIONS) return;
    for (const [id, op] of this.operations.entries()) {
      if (this.operations.size <= MAX_SETTLED_OPERATIONS) break;
      if (op.status === 'completed' || op.status === 'failed') {
        this.operations.delete(id);
      }
    }
  }
}
