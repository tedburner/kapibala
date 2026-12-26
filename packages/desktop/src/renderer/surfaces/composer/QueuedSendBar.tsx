import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n.js';
import {
  type QueuedFollowUp,
  selectImageAttachments,
  selectReferenceChips,
  useSessionStore,
} from '../../stores/index.js';
import { Badge, Button, Icon, IconButton } from '../../ui/index.js';
import { reorderQueuedItems, resolveQueueSteerCapability } from './useQueueSteer.js';
export { dispatchQueuedSteer } from './steer-dispatch.js';

/** 排队状态机跟踪快照：绑定 `scopeKey` 与瞬态 `busy` 挂起标志，防止跨会话误发或卡死。 */
export interface QueueFlushTracker {
  readonly scopeKey: string;
  readonly isRunning: boolean;
  readonly pendingFlush: boolean;
}

/**
 * 纯函数推进排队发送状态机：
 * - `scopeKey` 切换时仅重置跟踪基线，绝不把旧会话的运行结束误判为新会话的触发条件；
 * - 同一会话从 `isRunning: true -> false` 且未受阻断（失败/中断/断线）时置位 `pendingFlush`，若当下 `busy` 为真则保留待刷标志直至 `busy` 解除；
 * - 任一受阻断终态（`blocked: true`）立即清零 `pendingFlush` 并标记 `paused`，防止前序失败后继续连发后续追问。
 */
export function stepQueueFlushTracker(
  prev: QueueFlushTracker,
  next: {
    readonly scopeKey: string;
    readonly isRunning: boolean;
    readonly busy: boolean;
    readonly blocked?: boolean;
  },
): {
  readonly tracker: QueueFlushTracker;
  readonly shouldFlush: boolean;
  readonly paused: boolean;
} {
  if (prev.scopeKey !== next.scopeKey) {
    return {
      tracker: { scopeKey: next.scopeKey, isRunning: next.isRunning, pendingFlush: false },
      shouldFlush: false,
      paused: false,
    };
  }
  const justFinished = prev.isRunning && !next.isRunning;
  if (next.blocked && !next.isRunning) {
    return {
      tracker: { scopeKey: next.scopeKey, isRunning: false, pendingFlush: false },
      shouldFlush: false,
      paused: justFinished || prev.pendingFlush,
    };
  }
  const pending = next.isRunning ? false : prev.pendingFlush || justFinished;
  if (pending && !next.isRunning && !next.busy) {
    return {
      tracker: { scopeKey: next.scopeKey, isRunning: false, pendingFlush: false },
      shouldFlush: true,
      paused: false,
    };
  }
  return {
    tracker: { scopeKey: next.scopeKey, isRunning: next.isRunning, pendingFlush: pending },
    shouldFlush: false,
    paused: false,
  };
}

/**
 * 将取回的排队文本与当前未发草稿无损拼接：
 * 两者均非空时以空行分隔（排队内容置顶，保留当前正在输入的草稿不丢失）。
 */
export function mergeQueuedTextWithDraft(queuedText: string, currentDraft: string): string {
  if (!currentDraft.trim()) return queuedText;
  if (!queuedText.trim()) return currentDraft;
  return `${queuedText.trimEnd()}\n\n${currentDraft.trimStart()}`;
}

/**
 * 将排队追问无损合流回填到当前草稿、引用胶囊与图片附件托盘：
 * - 草稿非空时将排队文本置于上方并以空行拼接当前未发草稿，绝不覆盖或丢失草稿；
 * - 引用胶囊与图片附件经 `SessionStore` 按 `id`/`target` 与 `blobSha256` 去重合并。
 */
export function restoreQueuedPayloadToDraft(
  scopeKey: string,
  payload: QueuedFollowUp,
  updateDraft: (next: string) => void,
  currentDraftOverride?: string,
): void {
  const cur = useSessionStore.getState();
  const existingDraft = currentDraftOverride ?? cur.draftsByKey[scopeKey] ?? '';
  updateDraft(mergeQueuedTextWithDraft(payload.text, existingDraft));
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

/**
 * 排队消息允许在草稿非空时点击编辑（UX-5）：回填路径走无损合流拼接与引用/图片去重，不再硬锁编辑按钮。
 */
export function canEditQueued(
  _text?: string,
  _references?: number,
  _attachments?: number,
): boolean {
  return true;
}

/**
 * 运行中排队追问预览条：
 * - 正常完成后自动派发队首；前序失败、主动停止或断线时暂停队列，保留顺序并提供「继续发送」「清空」；
 * - 多条排队时可展开列表逐条查看、无损合流编辑或取消任意条目。
 */
export function QueuedSendBar(props: {
  readonly scopeKey: string;
  readonly isRunning: boolean;
  readonly busy: boolean;
  readonly blocked?: boolean;
  readonly canEdit?: boolean;
  readonly harnessKind?: 'native' | 'external';
  readonly onSteer?: (item: QueuedFollowUp) => void;
  /** 可选受控排队列表覆盖项（缺省直接订阅 `useSessionStore`）。 */
  readonly queuedItems?: readonly QueuedFollowUp[];
  readonly onDispatch: (payload: QueuedFollowUp) => Promise<boolean>;
  readonly onRestoreToDraft: (payload: QueuedFollowUp) => void;
}) {
  const { t } = useI18n();
  const {
    scopeKey,
    isRunning,
    busy,
    blocked = false,
    canEdit = true,
    queuedItems,
    onDispatch,
    onRestoreToDraft,
  } = props;
  const storeQueue = useSessionStore((s) => s.queuedSendByKey[scopeKey]);
  const queue = queuedItems ?? storeQueue;
  const [paused, setPaused] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const callbacksRef = useRef({ onDispatch, onRestoreToDraft });
  callbacksRef.current = { onDispatch, onRestoreToDraft };
  const trackerRef = useRef<QueueFlushTracker>({
    scopeKey,
    isRunning,
    pendingFlush: false,
  });

  const dispatchHead = useCallback(
    (item: QueuedFollowUp) => {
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
          restore(item);
        } else {
          const queues = state.queuedSendByKey;
          useSessionStore.setState({
            queuedSendByKey: { ...queues, [scopeKey]: [item, ...(queues[scopeKey] ?? [])] },
          });
        }
      };
      void callbacksRef.current.onDispatch(item).then((accepted) => {
        if (!accepted) {
          setPaused(true);
          recover();
        }
      });
    },
    [scopeKey],
  );

  useEffect(() => {
    const prevScope = trackerRef.current.scopeKey;
    const {
      tracker,
      shouldFlush,
      paused: nextPaused,
    } = stepQueueFlushTracker(trackerRef.current, {
      scopeKey,
      isRunning,
      busy,
      blocked,
    });
    trackerRef.current = tracker;
    if (prevScope !== scopeKey) {
      setPaused(false);
      setExpanded(false);
      return;
    }
    if (isRunning) {
      setPaused(false);
      return;
    }
    const store = useSessionStore.getState();
    const hasQueued = (store.queuedSendByKey[scopeKey]?.length ?? 0) > 0;
    if (nextPaused) {
      store.consumeScopeCancelled(scopeKey);
      if (hasQueued) setPaused(true);
      return;
    }
    if (!shouldFlush) return;
    if (store.consumeScopeCancelled(scopeKey)) {
      if (hasQueued) setPaused(true);
      return;
    }
    const head = store.shiftQueuedSend(scopeKey);
    if (!head) return;
    dispatchHead(head);
  }, [blocked, busy, dispatchHead, isRunning, scopeKey]);

  const head = queue?.[0];
  if (!head || !queue) return null;
  const extraCount = queue.length - 1;
  const previewOf = (item: QueuedFollowUp) =>
    item.text.trim() ||
    (item.attachments && item.attachments.length > 0
      ? `[${item.attachments.length} ${t('composer.queuedImages')}]`
      : '');
  const headPreview = previewOf(head);
  const editAt = (index: number) => {
    if (!canEdit) return;
    const removed = useSessionStore.getState().removeQueuedSendAt(scopeKey, index);
    if (removed) onRestoreToDraft(removed);
  };
  const cancelAt = (index: number) => {
    useSessionStore.getState().removeQueuedSendAt(scopeKey, index);
  };
  const moveItem = (fromIndex: number, toIndex: number) => {
    const state = useSessionStore.getState();
    const cur = state.queuedSendByKey[scopeKey];
    if (!cur) return;
    const reordered = reorderQueuedItems(cur, fromIndex, toIndex);
    if (reordered === cur) return;
    useSessionStore.setState({
      queuedSendByKey: { ...state.queuedSendByKey, [scopeKey]: [...reordered] },
    });
  };
  const steerCap = resolveQueueSteerCapability(props.harnessKind ?? 'native');
  return (
    <output className="kpbl-queued-wrap">
      <div className="kpbl-queued-bar">
        <Icon name="alarm" size={13} />
        <span className="kpbl-queued-label">
          {paused ? t('composer.queuedPausedLabel') : t('composer.queuedLabel')}
        </span>
        {extraCount > 0 ? (
          <button
            type="button"
            className="kpbl-queued-toggle"
            aria-expanded={expanded}
            aria-label={
              expanded
                ? t('composer.queuedCollapseAria')
                : t('composer.queuedExpandAria', { count: queue.length })
            }
            onClick={() => setExpanded((v) => !v)}
          >
            <Badge tone={paused ? 'warning' : 'neutral'}>{`+${extraCount}`}</Badge>
          </button>
        ) : null}
        <span className="kpbl-queued-text" title={headPreview}>
          {headPreview}
        </span>
        <div className="inline-flex shrink-0 items-center gap-1">
          {paused ? (
            <>
              <Button
                size="xs"
                variant="outline"
                disabled={busy || isRunning}
                onClick={() => {
                  const nextHead = useSessionStore.getState().shiftQueuedSend(scopeKey);
                  if (!nextHead) return;
                  setPaused(false);
                  dispatchHead(nextHead);
                }}
              >
                {t('composer.queuedContinue')}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  setPaused(false);
                  setExpanded(false);
                  useSessionStore.getState().clearQueuedSend(scopeKey);
                }}
              >
                {t('composer.queuedClear')}
              </Button>
            </>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            disabled={!canEdit}
            title={canEdit ? undefined : t('composer.queuedDraftOccupied')}
            onClick={() => editAt(0)}
          >
            {t('composer.queuedEdit')}
          </Button>
          <IconButton
            size="xs"
            icon="x"
            aria-label={t('composer.queuedCancelAria')}
            onClick={() => cancelAt(0)}
          />
        </div>
      </div>
      {expanded && queue.length > 1 ? (
        <ul className="kpbl-queued-list">
          {queue.map((item, idx) => {
            const text = previewOf(item);
            return (
              <li key={`${idx}:${text}`} className="kpbl-queued-item">
                <span className="kpbl-queued-index">{idx + 1}.</span>
                <span className="kpbl-queued-text" title={text}>
                  {text}
                </span>
                <div className="inline-flex shrink-0 items-center gap-1">
                  {idx > 0 ? (
                    <IconButton
                      size="xs"
                      icon="arrow-up"
                      aria-label="上移排队消息"
                      onClick={() => moveItem(idx, idx - 1)}
                    />
                  ) : null}
                  {idx < queue.length - 1 ? (
                    <IconButton
                      size="xs"
                      icon="arrow-down"
                      aria-label="下移排队消息"
                      onClick={() => moveItem(idx, idx + 1)}
                    />
                  ) : null}
                  {props.onSteer ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!steerCap.supported || busy}
                      title={steerCap.reason}
                      onClick={() => {
                        const removed = useSessionStore
                          .getState()
                          .removeQueuedSendAt(scopeKey, idx);
                        if (removed) props.onSteer?.(removed);
                      }}
                    >
                      Steer
                    </Button>
                  ) : null}
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!canEdit}
                    title={canEdit ? undefined : t('composer.queuedDraftOccupied')}
                    onClick={() => editAt(idx)}
                  >
                    {t('composer.queuedEdit')}
                  </Button>
                  <IconButton
                    size="xs"
                    icon="x"
                    aria-label={t('composer.queuedCancelAria')}
                    onClick={() => cancelAt(idx)}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </output>
  );
}
