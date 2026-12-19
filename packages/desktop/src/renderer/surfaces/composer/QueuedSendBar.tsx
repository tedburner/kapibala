import { useEffect, useRef } from 'react';
import { useI18n } from '../../i18n.js';
import {
  type QueuedFollowUp,
  selectImageAttachments,
  selectReferenceChips,
  useSessionStore,
} from '../../stores/index.js';
import { Badge, Button, Icon, IconButton } from '../../ui/index.js';

/** 排队状态机跟踪快照：绑定 `scopeKey` 与瞬态 `busy` 挂起标志，防止跨会话误发或卡死。 */
export interface QueueFlushTracker {
  readonly scopeKey: string;
  readonly isRunning: boolean;
  readonly pendingFlush: boolean;
}

/**
 * 纯函数推进排队发送状态机：
 * - `scopeKey` 切换时仅重置跟踪基线，绝不把旧会话的运行结束误判为新会话的触发条件；
 * - 同一会话从 `isRunning: true -> false` 时置位 `pendingFlush`，若当下 `busy` 为真则保留待刷标志直至 `busy` 解除。
 */
export function stepQueueFlushTracker(
  prev: QueueFlushTracker,
  next: { readonly scopeKey: string; readonly isRunning: boolean; readonly busy: boolean },
): { readonly tracker: QueueFlushTracker; readonly shouldFlush: boolean } {
  if (prev.scopeKey !== next.scopeKey) {
    return {
      tracker: { scopeKey: next.scopeKey, isRunning: next.isRunning, pendingFlush: false },
      shouldFlush: false,
    };
  }
  const justFinished = prev.isRunning && !next.isRunning;
  const pending = next.isRunning ? false : prev.pendingFlush || justFinished;
  if (pending && !next.isRunning && !next.busy) {
    return {
      tracker: { scopeKey: next.scopeKey, isRunning: false, pendingFlush: false },
      shouldFlush: true,
    };
  }
  return {
    tracker: { scopeKey: next.scopeKey, isRunning: next.isRunning, pendingFlush: pending },
    shouldFlush: false,
  };
}

/** 将排队追问回填到当前草稿、引用胶囊与图片附件托盘，供用户修订。 */
export function restoreQueuedPayloadToDraft(
  scopeKey: string,
  payload: QueuedFollowUp,
  updateDraft: (next: string) => void,
): void {
  updateDraft(payload.text);
  const cur = useSessionStore.getState();
  for (const chip of payload.references) cur.addReferenceChip(scopeKey, chip);
  for (const att of payload.attachments ?? [])
    cur.addImageAttachment(scopeKey, { attachment: att });
}

/** 将当前输入载荷追加到运行中 FIFO 发送队列并清空草稿与附件托盘（不覆盖前序排队消息）。 */
export function enqueueFollowUpPayload(
  scopeKey: string,
  payload: QueuedFollowUp,
  isExternalHarness: boolean,
  updateDraft: (next: string) => void,
): void {
  const cur = useSessionStore.getState();
  cur.enqueueQueuedSend(scopeKey, payload);
  updateDraft('');
  cur.clearReferenceChips(scopeKey);
  if (!payload.text.startsWith('/') && !isExternalHarness) cur.clearImageAttachments(scopeKey);
}

/** 统一派发输入载荷并在非受控草稿模式下清理提交后的草稿与附件，返回发送是否被下游接受。 */
export function dispatchComposerPayload(params: {
  readonly scopeKey: string;
  readonly payload: QueuedFollowUp;
  readonly isExternalHarness: boolean;
  readonly controlledDraft: boolean;
  readonly clearDraftAfter: boolean;
  readonly onSend: (payload: QueuedFollowUp) => void | boolean | Promise<boolean> | Promise<void>;
}): Promise<boolean> {
  const finish = (accepted: unknown): boolean => {
    if (accepted === false) return false;
    if (!params.controlledDraft && params.clearDraftAfter) {
      finalizeSubmittedDraft(params.scopeKey, params.payload.text, params.isExternalHarness);
    }
    return true;
  };
  try {
    const outcome = params.onSend(params.payload);
    if (outcome && typeof (outcome as PromiseLike<unknown>).then === 'function') {
      return Promise.resolve(outcome).then(finish, () => false);
    }
    return Promise.resolve(finish(outcome));
  } catch {
    return Promise.resolve(false);
  }
}

/** 发送成功后清理草稿、引用与图片托盘；斜杠命令与外部代理保留暂存图片。 */
export function finalizeSubmittedDraft(
  scopeKey: string,
  payloadText: string,
  isExternalHarness: boolean,
): void {
  const cur = useSessionStore.getState();
  if (payloadText && (cur.draftsByKey[scopeKey] ?? '').trim() === payloadText) {
    cur.recordSubmittedPrompt(scopeKey, payloadText);
  } else if (!payloadText) {
    cur.setDraft(scopeKey, '');
  }
  if (selectReferenceChips(cur, scopeKey).length > 0) cur.clearReferenceChips(scopeKey);
  if (
    !payloadText.startsWith('/') &&
    !isExternalHarness &&
    selectImageAttachments(cur, scopeKey).length > 0
  ) {
    cur.clearImageAttachments(scopeKey);
  }
}

/** 编辑只允许回填空输入区。未提交的文字、引用和附件不得自动入队或与旧追问合并。 */
export function canEditQueued(text: string, references: number, attachments: number) {
  return !text && !references && !attachments;
}

/** 运行中排队追问预览条：展示队首摘要与剩余条数，提供「编辑」回填草稿与「取消」移除；发送被拒时自动回填草稿防丢字。 */
export function QueuedSendBar(props: {
  readonly scopeKey: string;
  readonly isRunning: boolean;
  readonly busy: boolean;
  readonly canEdit: boolean;
  readonly onDispatch: (payload: QueuedFollowUp) => Promise<boolean>;
  readonly onRestoreToDraft: (payload: QueuedFollowUp) => void;
}) {
  const { t } = useI18n();
  const { scopeKey, isRunning, busy, onDispatch, onRestoreToDraft } = props;
  const queue = useSessionStore((s) => s.queuedSendByKey[scopeKey]);
  const callbacksRef = useRef({ onDispatch, onRestoreToDraft });
  callbacksRef.current = { onDispatch, onRestoreToDraft };
  const trackerRef = useRef<QueueFlushTracker>({
    scopeKey,
    isRunning,
    pendingFlush: false,
  });

  useEffect(() => {
    const { tracker, shouldFlush } = stepQueueFlushTracker(trackerRef.current, {
      scopeKey,
      isRunning,
      busy,
    });
    trackerRef.current = tracker;
    if (!shouldFlush) return;
    const store = useSessionStore.getState();
    const wasCancelled = store.consumeScopeCancelled(scopeKey);
    const head = store.shiftQueuedSend(scopeKey);
    if (!head) return;
    // 异步拒发时用户可能已切换会话或开始下一条草稿。仅空输入框可回填，否则放回原队首。
    const restore = callbacksRef.current.onRestoreToDraft;
    const recover = () => {
      const state = useSessionStore.getState();
      if (
        trackerRef.current.scopeKey === scopeKey &&
        !state.draftsByKey[scopeKey] &&
        !selectReferenceChips(state, scopeKey).length &&
        !selectImageAttachments(state, scopeKey).length
      ) {
        restore(head);
      } else {
        const queues = state.queuedSendByKey;
        useSessionStore.setState({
          queuedSendByKey: { ...queues, [scopeKey]: [head, ...(queues[scopeKey] ?? [])] },
        });
      }
    };
    if (wasCancelled) recover();
    else
      void callbacksRef.current.onDispatch(head).then((accepted) => {
        if (!accepted) recover();
      });
  }, [busy, isRunning, scopeKey]);

  const head = queue?.[0];
  if (!head) return null;
  const extraCount = (queue?.length ?? 1) - 1;
  const preview =
    head.text.trim() ||
    (head.attachments && head.attachments.length > 0
      ? `[${head.attachments.length} ${t('composer.queuedImages')}]`
      : '');
  return (
    <output className="kpbl-queued-bar">
      <Icon name="alarm" size={13} />
      <span className="kpbl-queued-label">{t('composer.queuedLabel')}</span>
      {extraCount > 0 ? <Badge tone="neutral">{`+${extraCount}`}</Badge> : null}
      <span className="kpbl-queued-text" title={preview}>
        {preview}
      </span>
      <div className="inline-flex shrink-0 items-center gap-1">
        <Button
          size="xs"
          variant="ghost"
          disabled={!props.canEdit}
          title={props.canEdit ? undefined : t('composer.queuedDraftOccupied')}
          onClick={() => {
            if (!props.canEdit) return;
            const shifted = useSessionStore.getState().shiftQueuedSend(scopeKey);
            if (shifted) onRestoreToDraft(shifted);
          }}
        >
          {t('composer.queuedEdit')}
        </Button>
        <IconButton
          size="xs"
          icon="x"
          aria-label={t('composer.queuedCancelAria')}
          onClick={() => {
            useSessionStore.getState().shiftQueuedSend(scopeKey);
          }}
        />
      </div>
    </output>
  );
}
