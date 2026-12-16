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
import { OmniComposerBar, type OmniComposerBarProps } from './OmniComposerBar.js';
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
    Pick<OmniComposerBarProps, 'currentBranch' | 'branches' | 'activeWorktreeBranch'>,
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
  const updateDraft = (next: string) =>
    props.onDraftChange
      ? props.onDraftChange(next)
      : useSessionStore.getState().setDraft(scopeKey, next);
  const addImage =
    props.onAddImageAttachment ??
    ((item: StagedImageAttachment) =>
      useSessionStore.getState().addImageAttachment(scopeKey, item));
  const removeImage =
    props.onRemoveImageAttachment ??
    ((sha: string) => useSessionStore.getState().removeImageAttachment(scopeKey, sha));

  const isExternalHarness = Boolean(props.selectedHarness);
  const untrustedBlocked = Boolean(activeSpace && !activeSpace.trusted);
  const missingKeyBlocked =
    props.missingApiKey ?? (!isExternalHarness && models.length === 0 && !isOpenedSession);
  const img = useComposerImageStaging({
    staged: stagedImages,
    disabled: busy || isRunning || untrustedBlocked || isExternalHarness,
    sessionKey: scopeKey,
    workspaceId: activeSpace?.id ?? workspaceId,
    worktreeId: props.worktreeId,
    bridge: props.mediaBridge,
    onAdd: addImage,
  });

  const acceptEntry = (entry: ComposerCompletionEntry | undefined) => {
    const trig = pop.activeTrigger;
    if (!entry || !trig) return;
    if (entry.kind === 'command' || entry.kind === 'skill') {
      updateDraft(entry.insertText);
    } else if (entry.kind === 'file' && trig.mode === 'at') {
      const targetPath = entry.insertText.startsWith('@')
        ? entry.insertText.slice(1)
        : entry.insertText;
      if (isRasterImagePath(targetPath) && !isExternalHarness) {
        void img.stageWorkspaceImage(targetPath);
        updateDraft(draft.slice(0, trig.atIndex));
      } else {
        updateDraft(`${draft.slice(0, trig.atIndex)}${entry.insertText} `);
      }
    } else if (entry.kind === 'agent' && trig.mode === 'at') {
      const prefix = draft.slice(0, trig.atIndex);
      updateDraft(
        prefix.trim().length === 0 && !isExternalHarness
          ? `/delegate --agent ${entry.agentName} `
          : `${prefix}@${entry.agentName} `,
      );
    } else if (entry.kind === 'session_ref' && trig.mode === 'at') {
      if (props.onAddReferenceChip) props.onAddReferenceChip(entry.chip);
      else useSessionStore.getState().addReferenceChip(scopeKey, entry.chip);
      updateDraft(draft.slice(0, trig.atIndex));
    }
    pop.setHighlightIdx(0);
  };

  const trimmedDraft = draft.trim();
  const isSlashCommand = trimmedDraft.startsWith('/');
  const explicitKeyBlocked = props.missingApiKey === true && !isSlashCommand;
  const canSubmit =
    (Boolean(trimmedDraft) || (!isExternalHarness && stagedImages.length > 0)) &&
    !busy &&
    !isRunning &&
    !untrustedBlocked &&
    !explicitKeyBlocked;

  const submitNow = () => {
    if (!canSubmit) return;
    const snapshotChips = [...chips];
    const snapshotAttachments =
      !isExternalHarness && !isSlashCommand ? stagedImages.map((s) => s.attachment) : [];
    const finish = (accepted: unknown) => {
      if (accepted === false || props.onDraftChange) return;
      const cur = useSessionStore.getState();
      if (trimmedDraft && (cur.draftsByKey[scopeKey] ?? '').trim() === trimmedDraft) {
        cur.recordSubmittedPrompt(scopeKey, trimmedDraft);
      } else if (!trimmedDraft) {
        cur.setDraft(scopeKey, '');
      }
      if (selectReferenceChips(cur, scopeKey).length > 0) cur.clearReferenceChips(scopeKey);
      // 斜杠命令（如 /model、/help）与外部代理会话不消费暂存图片，保留待用户正式发送原生消息时附带。
      if (
        !isSlashCommand &&
        !isExternalHarness &&
        selectImageAttachments(cur, scopeKey).length > 0
      ) {
        cur.clearImageAttachments(scopeKey);
      }
    };
    const outcome = props.onSend({
      text: trimmedDraft,
      references: snapshotChips,
      ...(snapshotAttachments.length > 0 ? { attachments: snapshotAttachments } : {}),
    });
    if (outcome && typeof (outcome as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(outcome).then(finish, () => {});
    } else finish(outcome);
  };

  useLayoutEffect(() => {
    void draft;
    void scopeKey;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [draft, scopeKey]);

  // 编辑历史消息回填草稿后主动聚焦并把光标移到末尾，省去用户二次点击输入框。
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
    e.currentTarget.style.height = 'auto';
    e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight, 200)}px`;
    pop.setHighlightIdx(0);
    updateDraft(e.currentTarget.value);
  };

  const stepHistory = (dir: -1 | 1) => {
    let nextVal: string | undefined;
    flushSync(() => {
      const res = useSessionStore.getState().recallPromptHistory(scopeKey, dir);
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

  const placeholderText = resolveComposerPlaceholder({
    isOpenedSession,
    placeholder: props.placeholder,
    sendShortcut,
    locale,
  });
  const guidance = pickOmniGuidance(untrustedBlocked, missingKeyBlocked, props, locale);
  const removeChip =
    props.onRemoveReferenceChip ??
    ((id: string) => useSessionStore.getState().removeReferenceChip(scopeKey, id));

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

        <textarea
          ref={textareaRef}
          rows={1}
          aria-label={t('composer.sendAria')}
          placeholder={placeholderText}
          value={draft}
          disabled={busy || isRunning}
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
            (props.onWorktreeEnabledChange ?? useSessionStore.getState().setWorktreeEnabled)(
              !wtEnabled,
            )
          }
          onWorktreeBranchChange={
            props.onWorktreeBranchChange ?? useSessionStore.getState().setWorktreeBranchDraft
          }
          onFilesSelected={(files) => void img.stageFiles(files)}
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
