import type {
  ViewExternalApproval,
  ViewExternalConfigOption,
  ViewNotice,
  ViewOperation,
} from '../../view-model/index.js';
import type { ExternalTranscriptProjector } from './drivers/acp/projector.js';
import type { ExternalSessionRecord } from './registry.js';
import type { ExternalActiveTurnBaseline } from './session-ops.js';
import type { ExternalApprovalDecision, ExternalDriverSessionHandle } from './types.js';

/** 流式文本/思考 chunk 合并推送窗口（50ms），避免高频单字符增量淹没 IPC。 */
export const STREAM_COALESCE_MS = 50;
/** 运行期单会话保留的诊断通知条数上限，防高频异常告警无限增长突破单帧预算。 */
export const MAX_LIVE_NOTICES = 32;

export interface LiveApprovalEntry {
  readonly requestId: string;
  readonly view: ViewExternalApproval;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly respond: (decision: ExternalApprovalDecision) => void;
}

export interface OpeningReservation {
  readonly projectRoot: string;
  readonly executionRoot: string;
  readonly title: string;
  readonly abort: AbortController;
  readonly settled: Promise<void>;
  readonly slot: LiveSessionSlot;
}

export interface LiveSessionSlot {
  record: ExternalSessionRecord;
  handle: ExternalDriverSessionHandle;
  readonly projector: ExternalTranscriptProjector;
  readonly approvals: Map<string, LiveApprovalEntry>;
  readonly notices: ViewNotice[];
  configOptions?: readonly ViewExternalConfigOption[];
  operation?: ViewOperation;
  sequence: number;
  coalesceTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
  configuring?: boolean;
  /** 提示词已进入启动门禁（等待执行锁或读取检查点）但尚未切换为 `running` 态时的同步互斥标记。 */
  launching?: boolean;
  closing?: Promise<void>;
  truncatedArchive: boolean;
  readonly secrets: readonly string[];
  activeTurnBaseline?: ExternalActiveTurnBaseline;
}
