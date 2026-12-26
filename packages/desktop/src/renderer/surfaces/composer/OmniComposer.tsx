import type { ViewImageAttachment } from '@kiturone/kapibala-host/view-model';
import { type ChangeEvent, type KeyboardEvent, useMemo, useRef, useState } from 'react';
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
import { Button, IconButton } from '../../ui/index.js';
import {
  CollaborationIntentBar,
  type CollaborationIntentDraft,
  ComposerReferenceChipsTray,
} from './CollaborationIntentBar.js';
import { ComposerAttachmentsTray, type ComposerMediaBridge } from './ComposerAttachments.js';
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
  dispatchQueuedSteer,
  enqueueFollowUpPayload,
  restoreQueuedPayloadToDraft,
} from './QueuedSendBar.js';
import {
  type ComposerCompletionCatalogProps,
  ReferencePopover,
  resolvePopoverKeyAction,
  useCompletionPopoverState,
} from './ReferencePopover.js';
import {
  applyComposerCompletionEntry,
  extractCrossProjectSources,
  toCollaborationReviewerOptions,
} from './composer-completion.js';
import {
  type ComposerFileDropBridge,
  useComposerDropAndRefs,
  useComposerTextareaSync,
} from './useComposerDropAndRefs.js';

export type { ComposerPermissionMode };
import type { CommandFeedbackItem, ComposerSendPayload } from './steer-dispatch.js';
export type { CommandFeedbackItem, ComposerSendPayload };
export interface OmniComposerProps
  extends Partial<Omit<ModelHarnessPickerProps, 'contextMode' | 'disabled'>>,
    OmniComposerBranchProps,
    ComposerCompletionCatalogProps {
  readonly sessionKey?: string | null;
  readonly workspaceId?: string | null;
  readonly worktreeId?: string | null;
  readonly spaces?: readonly WorkspaceSpace[];
  readonly isOpenedSession?: boolean;
  readonly steerRunId?: string;
  readonly isRunning?: boolean;
  readonly isCancelling?: boolean;
  readonly queueAutoFlushBlocked?: boolean;
  readonly busy?: boolean;
  readonly draft?: string;
  readonly placeholder?: string;
  readonly referenceChips?: readonly ReferenceChip[];
  readonly imageAttachments?: readonly StagedImageAttachment[];
  readonly mediaBridge?: ComposerMediaBridge;
  readonly fileDropBridge?: ComposerFileDropBridge;
  readonly collaborationIntent?: CollaborationIntentDraft | null;
  readonly onCollaborationIntentChange?: (intent: CollaborationIntentDraft | null) => void;
  readonly commandFeedbacks?: readonly CommandFeedbackItem[];
  readonly permissionMode?: ComposerPermissionMode;
  readonly canSwitchPermissionMode?: boolean;
  readonly worktreeEnabled?: boolean;
  readonly worktreeBranchDraft?: string;
  readonly missingApiKey?: boolean;
  readonly hideMissingKeyGuidance?: boolean;
  readonly quotaExhausted?: boolean;
  readonly queryQuota?: OmniComposerBarProps['queryQuota'];
  readonly readonlyArchiveActionLabel?: string;
  readonly stagedHintText?: string;
  readonly onCancelStaged?: () => void;
  readonly onDraftChange?: (draft: string) => void;
  readonly onSend: (
    payload: ComposerSendPayload,
  ) => void | boolean | Promise<boolean> | Promise<void>;
  readonly onCancel?: () => void;
  readonly onDismissFeedback?: (feedbackId: string) => void;
  readonly onAddReferenceChip?: (chip: ReferenceChip) => void;
  readonly onRemoveReferenceChip?: (chipId: string) => void;
  readonly onOpenReferenceFile?: (chip: ReferenceChip) => void;
  readonly onOpenReferenceSession?: (chip: ReferenceChip) => void;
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

  const [isComposing, setIsComposing] = useState(false);
  const [localCollabIntent, setLocalCollabIntent] = useState<CollaborationIntentDraft | null>(null);
  const collabIntent =
    props.collaborationIntent !== undefined ? props.collaborationIntent : localCollabIntent;
  const setCollabIntent = (next: CollaborationIntentDraft | null) => {
    if (props.onCollaborationIntentChange) props.onCollaborationIntentChange(next);
    else setLocalCollabIntent(next);
  };

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const activeSpace = spaces.find((s) => s.id === workspaceId) ?? spaces[0];
  const pop = useCompletionPopoverState(
    props,
    draft,
    activeSpace?.id ?? workspaceId,
    !props.selectedHarness,
    isComposing,
  );
  const store = useSessionStore.getState;
  const updateDraft = (next: string) =>
    props.onDraftChange ? props.onDraftChange(next) : store().setDraft(scopeKey, next);
  const addChip =
    props.onAddReferenceChip ?? ((c: ReferenceChip) => store().addReferenceChip(scopeKey, c));
  const removeChip =
    props.onRemoveReferenceChip ?? ((id: string) => store().removeReferenceChip(scopeKey, id));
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

  const drop = useComposerDropAndRefs({
    staged: stagedImages,
    disabled: busy || untrustedBlocked,
    isExternalHarness,
    sessionKey: scopeKey,
    workspaceId: activeSpace?.id ?? workspaceId,
    worktreeId: props.worktreeId,
    mediaBridge: props.mediaBridge,
    fileDropBridge: props.fileDropBridge,
    onAddImage: addImage,
    onAddReferenceChip: addChip,
    onRemoveReferenceChip: removeChip,
    onOpenReferenceFile: props.onOpenReferenceFile,
    onOpenReferenceSession: props.onOpenReferenceSession,
  });

  const reviewerOptions = useMemo(
    () => toCollaborationReviewerOptions(pop.effectiveAgents),
    [pop.effectiveAgents],
  );
  const crossProjectSources = useMemo(() => extractCrossProjectSources(chips), [chips]);

  const acceptEntry = (idx: number) =>
    applyComposerCompletionEntry({
      entry: pop.entries[idx],
      trigger: pop.activeTrigger,
      draft,
      isExternalHarness,
      updateDraft,
      addChip,
      stageWorkspaceImage: drop.stageWorkspaceImage,
      setCollabIntent,
      resetHighlight: () => pop.setHighlightIdx(0),
    });

  const trimmedDraft = draft.trim();
  const isSlashCommand = trimmedDraft.startsWith('/');
  const explicitKeyBlocked = props.missingApiKey === true && !isSlashCommand;
  const hasPayload = Boolean(trimmedDraft) || (!isExternalHarness && stagedImages.length > 0);
  const canSubmit = hasPayload && !busy && !untrustedBlocked && !explicitKeyBlocked;

  const dispatchPayload = (
    payload: QueuedFollowUp,
    clearDraftAfter: boolean,
    collaboration?: CollaborationIntentDraft,
  ) =>
    dispatchComposerPayload({
      scopeKey,
      payload,
      isExternalHarness,
      controlledDraft: Boolean(props.onDraftChange),
      clearDraftAfter,
      onSend: (item) =>
        props.onSend({
          ...(clearDraftAfter ? item : { ...item, queued: true }),
          ...(collaboration ? { collaboration } : {}),
        }),
    });

  const submitNow = () => {
    if (!canSubmit) return;
    const atts = !isExternalHarness && !isSlashCommand ? stagedImages.map((s) => s.attachment) : [];
    const payload: QueuedFollowUp = {
      text: trimmedDraft,
      references: [...chips],
      ...(atts.length > 0 ? { attachments: atts } : {}),
    };
    if (isRunning) {
      enqueueFollowUpPayload(scopeKey, payload, isExternalHarness, updateDraft);
      return;
    }
    const activeCollab = collabIntent ?? undefined;
    if (activeCollab) setCollabIntent(null);
    dispatchPayload(payload, true, activeCollab);
  };

  const stepHistory = useComposerTextareaSync({
    textareaRef,
    draft,
    scopeKey,
    onDraftChange: props.onDraftChange,
  });

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || isComposing) return;
    const len = pop.entries.length;
    if (pop.activeTrigger) {
      const action = resolvePopoverKeyAction({
        mode: pop.activeTrigger.mode,
        key: e.key,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        entryCount: len,
        highlighted: pop.entries[pop.highlightIdx],
        draft,
        sendShortcut,
      });
      if (action !== 'none') {
        e.preventDefault();
        if (action === 'tab_prev' || action === 'tab_next')
          pop.stepAtTab(action === 'tab_next' ? 1 : -1);
        else if (action === 'next' || action === 'prev')
          pop.setHighlightIdx((pop.highlightIdx + (action === 'next' ? 1 : len - 1)) % len);
        else if (action === 'submit') submitNow();
        else if (action === 'accept') acceptEntry(pop.highlightIdx);
        else pop.dismissTrigger();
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
    } else if (shouldSubmitComposerKey(e, sendShortcut)) {
      e.preventDefault();
      submitNow();
    }
  };

  const placeholderText = resolveComposerPlaceholder({
    isOpenedSession,
    isRunning,
    placeholder: props.placeholder,
    sendShortcut,
    locale,
  });
  const guidance = pickOmniGuidance(
    untrustedBlocked,
    !props.hideMissingKeyGuidance && missingKeyBlocked,
    props,
    locale,
  );

  return (
    <div className="kpbl-omni-shell">
      {pop.popoverProps ? (
        <ReferencePopover {...pop.popoverProps} onAcceptIndex={acceptEntry} />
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
        data-dragging={drop.dragging ? 'true' : 'false'}
        onDragOver={drop.handleDragOver}
        onDragLeave={drop.handleDragLeave}
        onDrop={drop.handleDrop}
      >
        <ComposerAttachmentsTray
          staged={stagedImages}
          dragging={drop.dragging}
          errorText={drop.errorText}
          previewItem={drop.previewItem}
          selectedModel={props.selectedModel}
          selectedHarness={props.selectedHarness}
          models={models}
          onRemove={removeImage}
          onPreview={drop.setPreviewItem}
          onClosePreview={() => drop.setPreviewItem(null)}
          onSelectModel={props.onSelectModel}
        />
        <ComposerReferenceChipsTray
          chips={chips}
          buildMenuItems={drop.buildChipMenuItems}
          onRemoveChip={removeChip}
        />
        {collabIntent ? (
          <CollaborationIntentBar
            intent={collabIntent}
            reviewers={reviewerOptions}
            allowAutoFix={!isExternalHarness}
            crossProjectSources={crossProjectSources}
            disabled={busy}
            onChange={setCollabIntent}
            onClear={() => setCollabIntent(null)}
          />
        ) : null}
        <QueuedSendBar
          canEdit={canEditQueued(draft, chips.length, stagedImages.length)}
          scopeKey={scopeKey}
          isRunning={isRunning}
          busy={busy}
          blocked={props.queueAutoFlushBlocked}
          harnessKind={props.sessionKey?.startsWith('external:') ? 'external' : 'native'}
          onSteer={props.steerRunId ? (q) => dispatchQueuedSteer(props, q.text) : undefined}
          onDispatch={(q) => dispatchPayload(q, false)}
          onRestoreToDraft={(q) => {
            restoreQueuedPayloadToDraft(scopeKey, q, updateDraft, draft);
            textareaRef.current?.focus();
          }}
        />
        <textarea
          ref={textareaRef}
          rows={1}
          aria-label={t('composer.sendAria')}
          placeholder={placeholderText}
          value={draft}
          disabled={busy}
          className="kpbl-omni-textarea"
          onCompositionStart={() => setIsComposing(true)}
          onCompositionEnd={() => setIsComposing(false)}
          onChange={(e: ChangeEvent<HTMLTextAreaElement>) => {
            pop.setHighlightIdx(0);
            updateDraft(e.currentTarget.value);
          }}
          onKeyDown={handleKeyDown}
          onPaste={drop.handlePaste}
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
          onFilesSelected={(files) => void drop.stageFiles(files)}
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
