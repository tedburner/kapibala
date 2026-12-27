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

import { type QueueFlushTracker, stepQueueFlushTracker } from './queue-payload.js';
export {
  type QueueFlushTracker,
  stepQueueFlushTracker,
  mergeQueuedTextWithDraft,
  restoreQueuedPayloadToDraft,
  enqueueFollowUpPayload,
  dispatchComposerPayload,
  finalizeSubmittedDraft,
  canEditQueued,
} from './queue-payload.js';
import { canSteerText, reserveSteer, useSteerPending } from './steer-dispatch.js';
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
  readonly onSteer?: (item: QueuedFollowUp) => boolean | Promise<boolean>;
  /** 可选受控排队列表覆盖项（缺省直接订阅 `useSessionStore`）。 */
  readonly queuedItems?: readonly QueuedFollowUp[];
  readonly onDispatch: (payload: QueuedFollowUp) => Promise<boolean>;
  readonly onRestoreToDraft: (payload: QueuedFollowUp) => void;
}) {
  const { t } = useI18n();
  const {
    scopeKey,
    isRunning,
    busy: dispatchBusy,
    blocked = false,
    canEdit = true,
    queuedItems,
    onDispatch,
    onRestoreToDraft,
  } = props;
  const pending = useSteerPending((s) => s.scopes.has(scopeKey));
  const busy = dispatchBusy || pending;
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
  const steerButton = (item: QueuedFollowUp) =>
    props.onSteer && isRunning ? (
      <Button
        size="xs"
        variant="ghost"
        disabled={!steerCap.supported || busy || blocked || !canSteerText(item)}
        title={
          steerCap.reason ??
          (!canSteerText(item) ? '仅支持不含附件、引用或命令的短文本' : undefined)
        }
        onClick={() => void reserveSteer(scopeKey, item, props.onSteer!)}
      >
        Steer
      </Button>
    ) : null;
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
          {!expanded || !extraCount ? steerButton(head) : null}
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
                  if (pending) return;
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
            disabled={!canEdit || pending}
            title={canEdit ? undefined : t('composer.queuedDraftOccupied')}
            onClick={() => editAt(0)}
          >
            {t('composer.queuedEdit')}
          </Button>
          <IconButton
            size="xs"
            icon="x"
            disabled={pending}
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
                  {steerButton(item)}
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!canEdit || pending}
                    title={canEdit ? undefined : t('composer.queuedDraftOccupied')}
                    onClick={() => editAt(idx)}
                  >
                    {t('composer.queuedEdit')}
                  </Button>
                  <IconButton
                    size="xs"
                    icon="x"
                    disabled={pending}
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
