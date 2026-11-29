import { create } from 'zustand';

/**
 * 输入框上方待确认操作的条目契约（017 §6.4 确认层）。
 *
 * 与 `UnifiedApprovalItem` 刻意分离：审批卡承载运行期权限裁决（带 120s 倒计时与会话缓存语义），
 * 而确认条目只承载「用户已在面板里显式点过按钮」的破坏性操作复核，无超时、无缓存、无快捷键放行。
 */
export interface PendingConfirmItem {
  readonly id: string;
  /** 归属会话标识；提供后仅在对应会话的输入坞呈现，并在会话切换/卸载时安全取消防误操作跨会话生效。 */
  readonly sessionKey?: string;
  readonly title: string;
  readonly description?: string;
  /** 逐行明细（如冲突文件清单），deck 内按等宽行呈现。 */
  readonly details?: readonly string[];
  readonly confirmLabel: string;
  readonly cancelLabel: string;
}

/** `requestConfirm` 的入参：除 id 外与 `PendingConfirmItem` 一致，id 由 store 生成。 */
export type ConfirmRequestInput = Omit<PendingConfirmItem, 'id'>;

export interface ConfirmStoreState {
  readonly pending: readonly PendingConfirmItem[];
  /** 内部状态维护入口；外部调用方一律走 `requestConfirm` / `resolveConfirm`。 */
  push(item: PendingConfirmItem): void;
  /** 移除条目；条目不存在时为幂等空操作。 */
  remove(id: string): void;
}

const resolvers = new Map<string, (confirmed: boolean) => void>();
let confirmSequence = 0;

export const useConfirmStore = create<ConfirmStoreState>((set) => ({
  pending: [],
  push: (item) => set((state) => ({ pending: [...state.pending, item] })),
  remove: (id) => set((state) => ({ pending: state.pending.filter((item) => item.id !== id) })),
}));

/**
 * 请求一次破坏性操作确认：条目呈现在输入框上方 `ConfirmDeck`（与审批卡同层位的独立确认层），
 * 返回的 Promise 在用户点击「确认」时兑现 `true`、「取消」或 Escape 时兑现 `false`。
 *
 * 边界：Promise 仅由 deck 的按钮决策兑现；调用方在等待期间必须自行保持按钮 `loading` 态，
 * 防止同一动作重复入队（DiffTab 以 `restoring` 标志承担该职责）。
 */
export function requestConfirm(input: ConfirmRequestInput): Promise<boolean> {
  confirmSequence += 1;
  const id = `confirm-${confirmSequence}`;
  return new Promise<boolean>((resolve) => {
    resolvers.set(id, resolve);
    useConfirmStore.getState().push({
      id,
      ...(input.sessionKey !== undefined ? { sessionKey: input.sessionKey } : {}),
      title: input.title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.details !== undefined ? { details: input.details } : {}),
      confirmLabel: input.confirmLabel,
      cancelLabel: input.cancelLabel,
    });
  });
}

/** 兑现指定条目并出队；未知 id 幂等返回，不抛错（deck 与请求方解耦的失败边界）。 */
export function resolveConfirm(id: string, confirmed: boolean): void {
  const resolver = resolvers.get(id);
  if (!resolver) return;
  resolvers.delete(id);
  useConfirmStore.getState().remove(id);
  resolver(confirmed);
}

/** 取消指定会话名下所有挂起确认条目（均兑现为 `false`），防止卸载或切会话后残留孤立 Promise 与跨会话误操作。 */
export function cancelConfirmsForSession(sessionKey: string): void {
  const targets = useConfirmStore
    .getState()
    .pending.filter((item) => item.sessionKey === sessionKey)
    .map((item) => item.id);
  for (const id of targets) {
    resolveConfirm(id, false);
  }
}
