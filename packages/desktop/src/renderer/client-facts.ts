import type { PresentationState } from '@kiturone/kapibala-host/view-model';
import type {
  Approval,
  InteractionRequest,
  PendingQuestion,
  RunReceipt,
} from '../shared/contracts.js';
import type { Inspection, RuntimeSnapshot } from '../shared/observations.js';
/** 外部事实快照只由 Host 通知更新，React 订阅它，不在 Zustand 复制会话状态。 */
export interface ClientFacts {
  state?: PresentationState;
  valid: boolean;
  runs: Readonly<Record<string, RunReceipt>>;
  approvals: readonly Approval[];
  questions: readonly PendingQuestion[];
  interactions: readonly InteractionRequest[];
  error?: string;
  runtime?: RuntimeSnapshot;
  runtimeValid?: boolean;
  inspection?: Inspection;
}
