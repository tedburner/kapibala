/** 渲染层收窄视图：只保留界面上真正用到的字段，避免把协议全部形状带进组件。 */
export interface BlockView {
  readonly id: string;
  readonly kind: string;
  readonly text: string;
  readonly toolName?: string;
  readonly toolVerb?: string;
}

export interface MessageView {
  readonly id: string;
  readonly role: string;
  readonly blocks: readonly BlockView[];
}

export interface ApprovalView {
  readonly approvalId: string;
  readonly runId: string;
  readonly toolName: string;
  readonly description: string;
  readonly expiresAt: number;
  readonly remoteSettleable: boolean;
}

export interface SnapshotView {
  readonly sessionEpoch: number;
  readonly expanded?: boolean;
  readonly subscriptionId: string;
  readonly conversationId: string;
  readonly title?: string;
  readonly messages: readonly MessageView[];
  readonly approvals: readonly ApprovalView[];
  readonly historyCursor?: string;
  readonly truncated: boolean;
}

export interface SessionSummaryView {
  readonly conversationId: string;
  readonly title: string;
  readonly running: boolean;
  readonly approvalCount: number;
}

export interface ModelView {
  readonly id: string;
  readonly name: string;
}

export interface WorkspaceView {
  readonly id: string;
  readonly name: string;
}

/** 把协议消息投影成界面块；未知块按文字处理，不猜测含义。 */
export function toMessages(
  raw: unknown,
  pending?: unknown,
  order?: readonly string[],
): MessageView[] {
  let messages = Array.isArray(raw) ? raw : [];
  if (Array.isArray(pending) && pending.length) {
    messages = messages.concat(pending);
    // 中断的片段可能早于下一轮。旧宿主缺少顺序时保持原有排列，未登记的消息排在末尾。
    if (Array.isArray(order)) {
      const positions = new Map(order.map((id, i) => [id, i]));
      messages.sort(
        (a, b) => (positions.get(a.id) ?? order.length) - (positions.get(b.id) ?? order.length),
      );
    }
  }
  return messages.map((item) => {
    const message = item as {
      id: string;
      role: string;
      blocks?: Array<{
        id: string;
        kind: string;
        text?: string;
        tool?: { displayName?: string; verb?: string };
      }>;
    };
    return {
      id: message.id,
      role: message.role,
      blocks: (message.blocks ?? []).map((block) => ({
        id: block.id,
        kind: block.kind,
        text: block.text ?? '',
        ...(block.tool?.verb ? { toolVerb: block.tool.verb } : {}),
        ...(block.tool?.displayName ? { toolName: block.tool.displayName } : {}),
      })),
    };
  });
}
