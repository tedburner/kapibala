import type { ViewQuestionRequest } from '@kiturone/kapibala-host/view-model';
import type { UnifiedApprovalItem, UnifiedThreadViewModel } from '../../adapters/index.js';
import { ApprovalDeck, type ApprovalDeckProps } from './ApprovalDeck.js';
import { ConfirmDeck } from './ConfirmDeck.js';
import { LiveStatusStrip, type LiveStatusStripProps } from './LiveStatusStrip.js';
import { OmniComposer, type OmniComposerProps } from './OmniComposer.js';
import { QuestionDeck, type QuestionDeckProps } from './QuestionDeck.js';

/**
 * `ComposerDock` 入参契约（017 §6.4 & 019 §4.3）：
 * - 自上而下同宽堆叠：`ConfirmDeck`（破坏性操作确认）→ `ApprovalDeck`（内联审批）→ `QuestionDeck`（结构化澄清卡）→
 *   `LiveStatusStrip`（动态单行状态条）→ `OmniComposer`（全能输入卡）；
 * - 坞顶附带 `20px` 线性渐隐遮罩（`.kpbl-composer-fade-mask`），与 `760px` 对话阅读列保持像素级居中对齐。
 */
export interface ComposerDockProps {
  readonly thread?: UnifiedThreadViewModel | null;
  readonly approvals?: readonly UnifiedApprovalItem[];
  readonly approvalProps?: Omit<ApprovalDeckProps, 'approvals' | 'sessionKey'>;
  readonly pendingQuestion?: ViewQuestionRequest | null;
  readonly questionProps?: Omit<QuestionDeckProps, 'request' | 'sessionKey'>;
  readonly statusStripProps?: Omit<
    LiveStatusStripProps,
    'sessionKey' | 'todos' | 'activeWatchesCount' | 'retryStatus' | 'worktreeBranch'
  >;
  readonly composerProps: OmniComposerProps;
}

/**
 * 底部全能非阻断输入坞容器（`ComposerDock`）。
 */
export function ComposerDock({
  thread,
  approvals,
  approvalProps,
  pendingQuestion,
  questionProps,
  statusStripProps,
  composerProps,
}: ComposerDockProps) {
  const resolvedSessionKey = thread?.sessionKey ?? composerProps.sessionKey ?? null;
  const resolvedApprovals = approvals ?? thread?.approvals ?? [];
  const resolvedQuestion =
    pendingQuestion !== undefined ? pendingQuestion : (thread?.pendingQuestion ?? null);
  const isRunning =
    composerProps.isRunning ??
    (thread
      ? thread.phase === 'starting' ||
        thread.phase === 'running' ||
        thread.phase === 'waiting_approval' ||
        thread.phase === 'cancelling'
      : false);
  const isCancelling = composerProps.isCancelling ?? thread?.phase === 'cancelling';
  const queueAutoFlushBlocked =
    composerProps.queueAutoFlushBlocked ??
    (thread
      ? thread.phase === 'failed' ||
        thread.phase === 'ended' ||
        thread.turns.at(-1)?.state === 'interrupted'
      : false);

  return (
    <div className="kpbl-composer-dock">
      <div aria-hidden="true" className="kpbl-composer-fade-mask" />
      <div className="kpbl-composer-stack">
        <ConfirmDeck sessionKey={resolvedSessionKey} />

        <ApprovalDeck
          sessionKey={resolvedSessionKey}
          approvals={resolvedApprovals}
          {...approvalProps}
        />

        <QuestionDeck
          sessionKey={resolvedSessionKey}
          request={resolvedQuestion}
          {...questionProps}
        />

        <LiveStatusStrip
          sessionKey={resolvedSessionKey}
          todos={thread?.todos}
          activeWatchesCount={thread?.activeWatchesCount ?? 0}
          retryStatus={thread?.retryStatus}
          worktreeBranch={thread?.worktree?.branch}
          {...statusStripProps}
        />

        <OmniComposer
          {...composerProps}
          activeWorktreeBranch={composerProps.activeWorktreeBranch ?? thread?.worktree?.branch}
          sessionKey={resolvedSessionKey}
          workspaceId={composerProps.workspaceId ?? thread?.workspaceId ?? null}
          isOpenedSession={composerProps.isOpenedSession ?? Boolean(thread)}
          isRunning={isRunning}
          isCancelling={isCancelling}
          queueAutoFlushBlocked={queueAutoFlushBlocked}
          canSwitchPermissionMode={
            composerProps.canSwitchPermissionMode ??
            (thread ? thread.capabilities.canSwitchPermissionMode : true)
          }
        />
      </div>
    </div>
  );
}
