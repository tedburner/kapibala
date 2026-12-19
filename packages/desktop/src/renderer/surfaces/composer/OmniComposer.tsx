import type { ViewImageAttachment } from '@kiturone/kapibala-host/view-model';
import { type ChangeEvent, type KeyboardEvent, useEffect, useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { shouldSubmitComposerKey } from '../../../shared/i18n/index.js';
import { useI18n } from '../../i18n.js';
import {
  type ComposerPermissionMode,
  pickOmniGuidance,
  resolveComposerPlaceholder,
} from '../../mode-labels.js';
import { isPromptHistoryBrowsing } from '../../prompt-history.js';
import {
  type QueuedFollowUp,
  type ReferenceChip,
  type StagedImageAttachment,
  type WorkspaceSpace,
  buildDraftScopeKey,
  selectImageAttachments,
  selectReferenceChips,
  useSessionStore,
  useSettingsStore,
} from '../../stores/index.js';
import { Button, Icon, IconButton } from '../../ui/index.js';
import {
  ComposerAttachmentsTray,
  type ComposerMediaBridge,
  useComposerImageStaging,
} from './ComposerAttachments.js';
import type { ModelHarnessPickerProps } from './ModelHarnessPicker.js';
import {
  OmniComposerBar,
  type OmniComposerBarProps,
  type OmniComposerBranchProps,
} from './OmniComposerBar.js';
import {
  QueuedSendBar,
  canEditQueued,
  dispatchComposerPayload,
  enqueueFollowUpPayload,
  restoreQueuedPayloadToDraft,
} from './QueuedSendBar.js';
import {
  type ComposerCompletionCatalogProps,
  type ComposerCompletionEntry,
  ReferencePopover,
  useCompletionPopoverState,
} from './ReferencePopover.js';
import { isRasterImagePath } from './image-compress.js';

export type { ComposerPermissionMode };

/** 命令执行回显卡片项。 */
export interface CommandFeedbackItem {
  readonly id: string;
  readonly lines: readonly string[];
}

/** 输入框发送载荷。 */
export interface ComposerSendPayload {
  /** 队列已在入队时移走原草稿，派发时不能再次清空正在编辑的新内容。 */
  readonly queued?: boolean;
  readonly text: string;
  readonly references: readonly ReferenceChip[];
  readonly attachments?: readonly ViewImageAttachment[];
}

/**
 * `OmniComposer` 入参契约：
 * 承载 `@引用` 与图片附件托盘、`/` 命令补全、双模 `@` 引用、粘贴/拖拽/选图、首尾光标历史召回与底栏控制。
 */
export interface OmniComposerProps
  extends Partial<Omit<ModelHarnessPickerProps, 'contextMode' | 'disabled'>>,
    OmniComposerBranchProps,
    ComposerCompletionCatalogProps {
  readonly sessionKey?: string | null;
  readonly workspaceId?: string | null;
  readonly worktreeId?: string | null;
  readonly spaces?: readonly WorkspaceSpace[];
  readonly isOpenedSession?: boolean;
  readonly isRunning?: boolean;
  readonly isCancelling?: boolean;
  readonly busy?: boolean;
  readonly draft?: string;
  readonly placeholder?: string;
  readonly referenceChips?: readonly ReferenceChip[];
  readonly imageAttachments?: readonly StagedImageAttachment[];
  readonly mediaBridge?: ComposerMediaBridge;
  readonly commandFeedbacks?: readonly CommandFeedbackItem[];
  readonly permissionMode?: ComposerPermissionMode;
  readonly canSwitchPermissionMode?: boolean;
  readonly worktreeEnabled?: boolean;
  readonly worktreeBranchDraft?: string;
  readonly missingApiKey?: boolean;
  /** 启动台已有独立首屏配置引导时隐藏输入卡底部重复的缺密钥提示。 */
  readonly hideMissingKeyGuidance?: boolean;
  readonly quotaExhausted?: boolean;
  /** 使用输入框已选代理的额度来源，缺省时不展示查询入口。 */
  readonly queryQuota?: OmniComposerBarProps['queryQuota'];
  readonly readonlyArchiveActionLabel?: string;
  readonly stagedHintText?: string;
  readonly onDraftChange?: (draft: string) => void;
  readonly onSend: (
    payload: ComposerSendPayload,
  ) => void | boolean | Promise<boolean> | Promise<void>;
  readonly onCancel?: () => void;
  readonly onDismissFeedback?: (feedbackId: string) => void;
  readonly onAddReferenceChip?: (chip: ReferenceChip) => void;
  readonly onRemoveReferenceChip?: (chipId: string) => void;
  readonly onAddImageAttachment?: (item: StagedImageAttachment) => void;
  readonly onRemoveImageAttachment?: (blobSha256: string) => void;
  readonly onSelectWorkspace?: (space: WorkspaceSpace) => void;
  readonly onCreateProject?: () => void;
  readonly onSelectPermissionMode?: (mode: ComposerPermissionMode) => void;
  readonly onWorktreeEnabledChange?: (enabled: boolean) => void;
  readonly onWorktreeBranchChange?: (branch: string) => void;
  readonly onRequestTrustWorkspace?: () => void;
  readonly onSwitchModel?: () => void;
  readonly onReadonlyArchiveAction?: () => void;
}

/** 全能内联输入主卡（`OmniComposer`）。 */
export function OmniComposer(props: OmniComposerProps) {
  const { spaces = [], models = [], busy = false, isRunning = false } = props;
  const sessionKey = props.sessionKey ?? null;
  const workspaceId = props.workspaceId ?? null;
  const permissionMode = props.permissionMode ?? 'Approval';
  const isOpenedSession = props.isOpenedSession ?? Boolean(sessionKey);
  const scopeKey = buildDraftScopeKey(sessionKey, workspaceId);
  const { locale, t } = useI18n();
  const sendShortcut = useSettingsStore((s) => s.general.sendShortcut);
  const storeDraft = useSessionStore((s) => s.draftsByKey[scopeKey] ?? '');
  const storeChips = useSessionStore((s) => selectReferenceChips(s, scopeKey));
  const storeImages = useSessionStore((s) => selectImageAttachments(s, scopeKey));
  const storeWtEnabled = useSessionStore((s) => s.worktreeEnabled);
  const storeWtBranch = useSessionStore((s) => s.worktreeBranchDraft);
  const draft = props.draft ?? storeDraft;
  const chips = props.referenceChips ?? storeChips;
  const stagedImages = props.imageAttachments ?? storeImages;
  const wtEnabled = props.worktreeEnabled ?? storeWtEnabled;
  const wtBranch = props.worktreeBranchDraft ?? storeWtBranch;

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const activeSpace = spaces.find((s) => s.id === workspaceId) ?? spaces[0];
  const pop = useCompletionPopoverState(
    props,
    draft,
    activeSpace?.id ?? workspaceId,
    !props.selectedHarness,
  );
  const store = useSessionStore.getState;
  const updateDraft = (next: string) =>
    props.onDraftChange ? props.onDraftChange(next) : store().setDraft(scopeKey, next);
  const addImage =
    props.onAddImageAttachment ??
    ((item: StagedImageAttachment) => store().addImageAttachment(scopeKey, item));
  const removeImage =
    props.onRemoveImageAttachment ??
    ((sha: string) => store().removeImageAttachment(scopeKey, sha));

  const isExternalHarness = Boolean(props.selectedHarness);
  const untrustedBlocked = Boolean(activeSpace && !activeSpace.trusted);
  const missingKeyBlocked =
    props.missingApiKey ?? (!isExternalHarness && models.length === 0 && !isOpenedSession);
  const img = useComposerImageStaging({
    staged: stagedImages,
    disabled: busy || untrustedBlocked || isExternalHarness,
    sessionKey: scopeKey,
    workspaceId: activeSpace?.id ?? workspaceId,
    worktreeId: props.worktreeId,
    bridge: props.mediaBridge,
    onAdd: addImage,
  });

  const acceptEntry = (entry: ComposerCompletionEntry | undefined) => {
    const trig = pop.activeTrigger;
    if (!entry || !trig) return;
    if (entry.kind === 'command' || entry.kind === 'skill') updateDraft(entry.insertText);
    else if (entry.kind === 'file' && trig.mode === 'at') {
      const p = entry.insertText.startsWith('@') ? entry.insertText.slice(1) : entry.insertText;
      if (isRasterImagePath(p) && !isExternalHarness) {
        void img.stageWorkspaceImage(p);
        updateDraft(draft.slice(0, trig.atIndex));
      } else updateDraft(`${draft.slice(0, trig.atIndex)}${entry.insertText} `);
    } else if (entry.kind === 'agent' && trig.mode === 'at') {
      const pre = draft.slice(0, trig.atIndex);
      updateDraft(
        pre.trim().length === 0 && !isExternalHarness
          ? `/delegate --agent ${entry.agentName} `
          : `${pre}@${entry.agentName} `,
      );
    } else if (entry.kind === 'session_ref' && trig.mode === 'at') {
      (props.onAddReferenceChip ?? ((c) => store().addReferenceChip(scopeKey, c)))(entry.chip);
      updateDraft(draft.slice(0, trig.atIndex));
    }
    pop.setHighlightIdx(0);
  };

  const trimmedDraft = draft.trim();
  const isSlashCommand = trimmedDraft.startsWith('/');
  const explicitKeyBlocked = props.missingApiKey === true && !isSlashCommand;
  const hasPayload = Boolean(trimmedDraft) || (!isExternalHarness && stagedImages.length > 0);
  const canSubmit = hasPayload && !busy && !untrustedBlocked && !explicitKeyBlocked;

  const dispatchPayload = (payload: QueuedFollowUp, clearDraftAfter: boolean) =>
    dispatchComposerPayload({
      scopeKey,
      payload,
      isExternalHarness,
      controlledDraft: Boolean(props.onDraftChange),
      clearDraftAfter,
      onSend: (item) => props.onSend(clearDraftAfter ? item : { ...item, queued: true }),
    });
  const restoreQueuedToDraft = (q: QueuedFollowUp) => {
    restoreQueuedPayloadToDraft(scopeKey, q, updateDraft);
    textareaRef.current?.focus();
  };
  const submitNow = () => {
    if (!canSubmit) return;
    const atts = !isExternalHarness && !isSlashCommand ? stagedImages.map((s) => s.attachment) : [];
    const payload: QueuedFollowUp = {
      text: trimmedDraft,
      references: [...chips],
      ...(atts.length > 0 ? { attachments: atts } : {}),
    };
    if (isRunning) enqueueFollowUpPayload(scopeKey, payload, isExternalHarness, updateDraft);
    else dispatchPayload(payload, true);
  };
  useLayoutEffect(() => {
    void draft;
    void scopeKey;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [draft, scopeKey]);
  useEffect(() => {
    const onFocusRequest = () => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    };
    window.addEventListener('kapibala:focus-composer', onFocusRequest);
    return () => window.removeEventListener('kapibala:focus-composer', onFocusRequest);
  }, []);

  const handleTextareaChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    pop.setHighlightIdx(0);
    updateDraft(e.currentTarget.value);
  };
  const stepHistory = (dir: -1 | 1) => {
    let nextVal: string | undefined;
    flushSync(() => {
      const res = store().recallPromptHistory(scopeKey, dir);
      if (!res.consumed || res.value === undefined) return;
      nextVal = res.value;
      props.onDraftChange?.(res.value);
    });
    if (nextVal !== undefined)
      textareaRef.current?.setSelectionRange(nextVal.length, nextVal.length);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    const len = pop.entries.length;
    if (pop.activeTrigger) {
      if (len > 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        pop.setHighlightIdx((pop.highlightIdx + (e.key === 'ArrowDown' ? 1 : len - 1)) % len);
        return;
      }
      if (len > 0 && (e.key === 'Tab' || e.key === 'Enter')) {
        e.preventDefault();
        const cur = pop.entries[pop.highlightIdx];
        const runCmd =
          e.key === 'Enter' &&
          (cur?.kind === 'command' || cur?.kind === 'skill') &&
          cur.insertText.trim() === draft.trim();
        if (runCmd) submitNow();
        else acceptEntry(cur);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        pop.dismissTrigger();
        return;
      }
    }
    const { selectionStart: s, selectionEnd: end, value } = e.currentTarget;
    const browsing = isPromptHistoryBrowsing(
      useSessionStore.getState().promptHistoryByKey[scopeKey],
    );
    if (e.key === 'ArrowUp' && s === end && (s === 0 || (browsing && s === value.length))) {
      e.preventDefault();
      stepHistory(-1);
    } else if (e.key === 'ArrowDown' && browsing && s === end && s === value.length) {
      e.preventDefault();
      stepHistory(1);
    } else if (
      shouldSubmitComposerKey(
        {
          key: e.key,
          shiftKey: e.shiftKey,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          isComposing: false,
        },
        sendShortcut,
      )
    ) {
      e.preventDefault();
      submitNow();
    }
  };

  const placeholderText =
    isRunning && !props.placeholder
      ? t('composer.placeholderRunning')
      : resolveComposerPlaceholder({
          isOpenedSession,
          placeholder: props.placeholder,
          sendShortcut,
          locale,
        });
  const showMissingKey = !props.hideMissingKeyGuidance && missingKeyBlocked;
  const guidance = pickOmniGuidance(untrustedBlocked, showMissingKey, props, locale);
  const removeChip =
    props.onRemoveReferenceChip ?? ((id: string) => store().removeReferenceChip(scopeKey, id));

  return (
    <div className="kpbl-omni-shell">
      {pop.popoverProps ? (
        <ReferencePopover
          {...pop.popoverProps}
          onAcceptIndex={(idx) => acceptEntry(pop.entries[idx])}
        />
      ) : null}
      {(props.commandFeedbacks ?? []).map((fb) => (
        <div key={fb.id} className="kpbl-omni-feedback">
          <div className="min-w-0 flex-1 whitespace-pre-wrap">{fb.lines.join('\n')}</div>
          {props.onDismissFeedback ? (
            <IconButton
              size="xs"
              icon="x"
              aria-label={t('composer.dismissFeedbackAria')}
              onClick={() => props.onDismissFeedback?.(fb.id)}
            />
          ) : null}
        </div>
      ))}

      <div
        className="kpbl-omni-card"
        data-dragging={img.dragging ? 'true' : 'false'}
        onDragOver={img.handleDragOver}
        onDragLeave={img.handleDragLeave}
        onDrop={img.handleDrop}
      >
        <ComposerAttachmentsTray
          staged={stagedImages}
          dragging={img.dragging}
          errorText={img.errorText}
          previewItem={img.previewItem}
          selectedModel={props.selectedModel}
          selectedHarness={props.selectedHarness}
          models={models}
          onRemove={removeImage}
          onPreview={img.setPreviewItem}
          onClosePreview={() => img.setPreviewItem(null)}
          onSelectModel={props.onSelectModel}
        />

        {chips.length > 0 ? (
          <div className="kpbl-omni-chips" aria-label={t('composer.attachedRefsAria')}>
            {chips.map((chip) => (
              <span key={chip.id} className="kpbl-ref-chip" title={chip.preview ?? chip.target}>
                <Icon name={chip.kind === 'file' ? 'file-code' : 'file-text'} size={12} />
                <span className="truncate">@{chip.label}</span>
                <IconButton
                  size="xs"
                  icon="x"
                  aria-label={t('composer.removeRefAria', { label: chip.label })}
                  onClick={() => removeChip(chip.id)}
                />
              </span>
            ))}
          </div>
        ) : null}

        <QueuedSendBar
          canEdit={canEditQueued(draft, chips.length, stagedImages.length)}
          scopeKey={scopeKey}
          isRunning={isRunning}
          busy={busy}
          onDispatch={(q) => dispatchPayload(q, false)}
          onRestoreToDraft={restoreQueuedToDraft}
        />
        <textarea
          ref={textareaRef}
          rows={1}
          aria-label={t('composer.sendAria')}
          placeholder={placeholderText}
          value={draft}
          disabled={busy}
          className="kpbl-omni-textarea"
          onChange={handleTextareaChange}
          onKeyDown={handleKeyDown}
          onPaste={img.handlePaste}
        />
        <OmniComposerBar
          {...props}
          spaces={spaces}
          activeSpace={activeSpace}
          isOpenedSession={isOpenedSession}
          busy={busy}
          isRunning={isRunning}
          untrustedBlocked={untrustedBlocked}
          canSubmit={canSubmit}
          permissionMode={permissionMode}
          wtEnabled={wtEnabled}
          wtBranch={wtBranch}
          onToggleWorktree={() =>
            (props.onWorktreeEnabledChange ?? store().setWorktreeEnabled)(!wtEnabled)
          }
          onWorktreeBranchChange={props.onWorktreeBranchChange ?? store().setWorktreeBranchDraft}
          onFilesSelected={(files) => void img.stageFiles(files)}
          onCancel={() => {
            store().markScopeCancelled(scopeKey);
            props.onCancel?.();
          }}
          onSubmit={submitNow}
        />

        {guidance ? (
          <div className="kpbl-omni-guidance">
            <span style={guidance.subtle ? { color: 'var(--kpbl-ink-subtle)' } : undefined}>
              {guidance.text}
            </span>
            {guidance.act && guidance.fn ? (
              <Button size="xs" variant="outline" onClick={guidance.fn}>
                {guidance.act}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
