import { useEffect, useRef } from 'react';
import { useI18n } from '../../i18n.js';
import {
  type QueuedFollowUp,
  selectImageAttachments,
  selectReferenceChips,
  useSessionStore,
} from '../../stores/index.js';
import { Button, Icon, IconButton } from '../../ui/index.js';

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

/** 将当前输入载荷加入运行中发送队列并清空草稿与附件托盘。 */
export function enqueueFollowUpPayload(
  scopeKey: string,
  payload: QueuedFollowUp,
  isExternalHarness: boolean,
  updateDraft: (next: string) => void,
): void {
  const cur = useSessionStore.getState();
  cur.setQueuedSend(scopeKey, payload);
  updateDraft('');
  cur.clearReferenceChips(scopeKey);
  if (!payload.text.startsWith('/') && !isExternalHarness) cur.clearImageAttachments(scopeKey);
}

/** 统一派发输入载荷并在非受控草稿模式下清理提交后的草稿与附件。 */
export function dispatchComposerPayload(params: {
  readonly scopeKey: string;
  readonly payload: QueuedFollowUp;
  readonly isExternalHarness: boolean;
  readonly controlledDraft: boolean;
  readonly clearDraftAfter: boolean;
  readonly onSend: (payload: QueuedFollowUp) => void | boolean | Promise<boolean> | Promise<void>;
}): void {
  const finish = (accepted: unknown) => {
    if (accepted === false || params.controlledDraft || !params.clearDraftAfter) return;
    finalizeSubmittedDraft(params.scopeKey, params.payload.text, params.isExternalHarness);
  };
  const outcome = params.onSend(params.payload);
  if (outcome && typeof (outcome as PromiseLike<unknown>).then === 'function') {
    void Promise.resolve(outcome).then(finish, () => {});
  } else {
    finish(outcome);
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

/** 运行中排队追问预览条：展示待发送摘要并提供「编辑」回填草稿与「取消」移除。 */
export function QueuedSendBar(props: {
  readonly scopeKey: string;
  readonly isRunning: boolean;
  readonly busy: boolean;
  readonly onDispatch: (payload: QueuedFollowUp) => void;
  readonly onRestoreToDraft: (payload: QueuedFollowUp) => void;
  readonly cancelTokenRef: { current: boolean };
}) {
  const { t } = useI18n();
  const { scopeKey, isRunning, busy, onDispatch, onRestoreToDraft, cancelTokenRef } = props;
  const queued = useSessionStore((s) => s.queuedSendByKey[scopeKey]);
  const prevRunningRef = useRef(isRunning);

  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = isRunning;
    if (isRunning) return;
    if (!wasRunning || busy || !queued) {
      cancelTokenRef.current = false;
      return;
    }
    const wasCancelled = cancelTokenRef.current;
    cancelTokenRef.current = false;
    useSessionStore.getState().clearQueuedSend(scopeKey);
    if (wasCancelled) onRestoreToDraft(queued);
    else onDispatch(queued);
  }, [busy, cancelTokenRef, isRunning, onDispatch, onRestoreToDraft, queued, scopeKey]);

  if (!queued) return null;
  const preview =
    queued.text.trim() ||
    (queued.attachments && queued.attachments.length > 0
      ? `[${queued.attachments.length} ${t('composer.queuedImages')}]`
      : '');
  return (
    <output className="kpbl-queued-bar">
      <Icon name="alarm" size={13} />
      <span className="kpbl-queued-label">{t('composer.queuedLabel')}</span>
      <span className="kpbl-queued-text" title={preview}>
        {preview}
      </span>
      <div className="inline-flex shrink-0 items-center gap-1">
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            useSessionStore.getState().clearQueuedSend(scopeKey);
            onRestoreToDraft(queued);
          }}
        >
          {t('composer.queuedEdit')}
        </Button>
        <IconButton
          size="xs"
          icon="x"
          aria-label={t('composer.queuedCancelAria')}
          onClick={() => useSessionStore.getState().clearQueuedSend(scopeKey)}
        />
      </div>
    </output>
  );
}
