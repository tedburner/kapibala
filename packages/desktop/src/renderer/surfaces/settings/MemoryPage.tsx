import { useCallback, useEffect, useRef, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import {
  Badge,
  Button,
  EmptyState,
  ModalDialog,
  SettingRow,
  SettingSection,
  TextArea,
} from '../../ui/index.js';
import { MemoryCreateNoteDialog, MemoryDangerDialogs } from './MemoryCreateNoteDialog.js';
import { INDEX_PATH, NOTE_NAME_RE, formatCount, usageTone } from './memory-helpers.js';

/** `MemoryPage` 入参契约：查看与维护用户主目录下按项目哈希隔离的 `MEMORY.md`。 */
export interface MemoryPageProps {
  readonly active?: boolean;
  readonly workspaceId?: string;
  readonly workspaceName?: string;
  readonly workspaceTrusted?: boolean;
  readonly sessionId?: string;
  readonly hostDown?: boolean;
}

type MemoryState = Output<'memory.state'>;
type MemoryFile = MemoryState['files'][number];

/** 壳内设置中心「记忆」独立设置页（M4 记忆管理面板）。 */
export function MemoryPage({
  active = true,
  workspaceId,
  workspaceName,
  workspaceTrusted = true,
  sessionId,
  hostDown = false,
}: MemoryPageProps) {
  const { t } = useI18n();
  const [state, setState] = useState<MemoryState>();
  const [draft, setDraft] = useState('');
  const [creating, setCreating] = useState(false);
  const [noteEdit, setNoteEdit] = useState<{
    path: string;
    content: string;
    truncated: boolean;
  }>();
  const [newNoteOpen, setNewNoteOpen] = useState(false);
  const [newNoteName, setNewNoteName] = useState('');
  const [newNoteContent, setNewNoteContent] = useState('');
  const [pendingDelete, setPendingDelete] = useState<string>();
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setError] = useState<string | null>('');
  const error = errorMessage ?? t('memory.loadFailed');
  const loadGeneration = useRef(0);

  const available = Boolean(workspaceId) && workspaceTrusted && !hostDown;

  const scope = { workspaceId: workspaceId ?? '', ...(sessionId ? { sessionId } : {}) };

  const load = useCallback(
    (replaceDraft = true) => {
      if (!workspaceId || !available || typeof window === 'undefined' || !window.kapibala) return;
      const generation = ++loadGeneration.current;
      void window.kapibala.memory
        .state(workspaceId, sessionId)
        .then((value) => {
          if (generation !== loadGeneration.current) return;
          setState(value);
          if (replaceDraft) setDraft(value.content);
          setError('');
        })
        .catch((err: unknown) => {
          if (generation === loadGeneration.current) {
            setError(err instanceof Error ? err.message : null);
          }
        });
    },
    [available, sessionId, workspaceId],
  );

  useEffect(() => {
    if (active) load();
    return () => {
      loadGeneration.current++;
    };
  }, [active, load]);

  const notes = state?.files.filter((file) => file.path !== state.path) ?? [];

  function fail(err: unknown, fallback: string): void {
    setError(err instanceof Error ? err.message : fallback);
  }

  /**
   * 截断快照默认不直接落盘：编辑区只持有前 200 行 / 25 KB，
   * 直接保存会把完整原文覆盖成截断版，因此超预算时必须经过一次显式确认。
   */
  function saveIndex(force = false): void {
    if (!available || busy) return;
    if (state?.truncated && !force) {
      setConfirmOverwrite(true);
      return;
    }
    setBusy(true);
    setError('');
    void window.kapibala.memory
      .write({ ...scope, content: draft, createOnly: creating })
      .then(() => {
        setCreating(false);
        setConfirmOverwrite(false);
        load();
      })
      .catch((err: unknown) => fail(err, t('memory.saveFailed')))
      .finally(() => setBusy(false));
  }

  function openNote(file: MemoryFile): void {
    if (!available || busy) return;
    setError('');
    setBusy(true);
    void window.kapibala.memory
      .read({ ...scope, path: file.path })
      .then((value) =>
        setNoteEdit({
          path: value.path,
          content: value.content,
          truncated: value.truncated,
        }),
      )
      .catch((err: unknown) => fail(err, t('memory.readNoteError')))
      .finally(() => setBusy(false));
  }

  function saveNote(): void {
    if (!available || !noteEdit || busy) return;
    setError('');
    setBusy(true);
    void window.kapibala.memory
      .write({ ...scope, path: noteEdit.path, content: noteEdit.content })
      .then(() => {
        setNoteEdit(undefined);
        load(false);
      })
      .catch((err: unknown) => fail(err, t('memory.saveNoteError')))
      .finally(() => setBusy(false));
  }

  function createNote(): void {
    if (!available || busy) return;
    const raw = newNoteName.trim();
    const path = raw.endsWith('.md') ? raw : `${raw}.md`;
    if (!NOTE_NAME_RE.test(path) || path.toLowerCase() === INDEX_PATH.toLowerCase()) {
      setError(t('memory.invalidName'));
      return;
    }
    setBusy(true);
    setError('');
    void window.kapibala.memory
      .write({ ...scope, path, content: newNoteContent, createOnly: true })
      .then(() => {
        setNewNoteOpen(false);
        setNewNoteName('');
        setNewNoteContent('');
        load(false);
      })
      .catch((err: unknown) => fail(err, t('memory.createError')))
      .finally(() => setBusy(false));
  }

  function deleteNote(): void {
    if (!available || !pendingDelete || busy) return;
    setBusy(true);
    setError('');
    void window.kapibala.memory
      .write({ ...scope, path: pendingDelete, delete: true })
      .then(() => {
        setPendingDelete(undefined);
        if (noteEdit?.path === pendingDelete) setNoteEdit(undefined);
        load(false);
      })
      .catch((err: unknown) => fail(err, t('memory.deleteError')))
      .finally(() => setBusy(false));
  }

  const pendingFile = state?.files.find((file) => file.path === pendingDelete);
  const closeOverwrite = () => {
    setConfirmOverwrite(false);
    setError('');
  };
  const closeDelete = () => {
    setPendingDelete(undefined);
    setError('');
  };
  const errorFeedback = error ? (
    <p className="kpbl-field-error p-3" role="alert">
      {error}
    </p>
  ) : null;

  return (
    <div className="kpbl-settings-stack">
      <SettingSection
        title={t('memory.sectionTitle')}
        description={t('memory.sectionDesc', {
          workspace: workspaceName ? t('memory.workspacePrefix', { name: workspaceName }) : '',
        })}
        actions={
          <Button
            variant="outline"
            size="sm"
            disabled={!available || !state || busy}
            leadingIcon="plus"
            onClick={() => {
              setError('');
              setNewNoteOpen(true);
            }}
          >
            {t('memory.createTitle')}
          </Button>
        }
      >
        {!available ? (
          <EmptyState
            icon="brain"
            title={
              !workspaceId
                ? t('memory.noWorkspace')
                : !workspaceTrusted
                  ? t('memory.untrusted')
                  : t('memory.hostDown')
            }
            description={t('memory.unavailableDesc')}
          />
        ) : !state ? (
          <EmptyState
            icon="brain"
            title={error ? t('memory.readError') : t('memory.loading')}
            action={error ? <Button onClick={() => load()}>{t('memory.retry')}</Button> : undefined}
          />
        ) : !state.exists && !creating ? (
          <EmptyState
            icon="brain"
            title={t('memory.noIndex')}
            description={t('memory.noIndexHint')}
            action={
              <Button variant="solid" size="sm" onClick={() => setCreating(true)}>
                {t('memory.createIndex')}
              </Button>
            }
          />
        ) : (
          <>
            <SettingRow
              align="start"
              title={t('memory.budget')}
              description={t('memory.fileSize', {
                lines: `${formatCount(state.lines)} / ${formatCount(state.maxLines)}`,
                bytes: `${formatCount(state.bytes)} / ${formatCount(state.maxBytes)}`,
              })}
              control={
                <span className="flex flex-wrap items-center gap-1">
                  <Badge tone={usageTone(state.lines, state.maxLines)}>
                    {state.lines > state.maxLines ? t('memory.linesOver') : t('memory.linesOk')}
                  </Badge>
                  <Badge tone={usageTone(state.bytes, state.maxBytes)}>
                    {state.bytes > state.maxBytes ? t('memory.bytesOver') : t('memory.bytesOk')}
                  </Badge>
                </span>
              }
            />
            {state.truncated ? (
              <SettingRow
                align="start"
                title={t('memory.truncated')}
                description={t('memory.truncatedHint')}
              />
            ) : null}
            <SettingRow align="start" title={t('memory.editPath', { path: state.path })}>
              <div className="kpbl-settings-stack">
                <TextArea
                  aria-label={t('memory.editIndex')}
                  rows={14}
                  mono
                  value={draft}
                  disabled={busy}
                  onValueChange={setDraft}
                />
                <div className="flex items-center gap-2">
                  <Button variant="solid" size="sm" disabled={busy} onClick={() => saveIndex()}>
                    {t('memory.saveIndex')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => setDraft(state.content)}
                  >
                    {t('memory.reset')}
                  </Button>
                </div>
              </div>
            </SettingRow>
          </>
        )}
        {!newNoteOpen && !noteEdit && !pendingDelete && !confirmOverwrite ? errorFeedback : null}
      </SettingSection>

      <SettingSection
        title={t('memory.topics')}
        info={t('memory.topicInfo')}
        description={t('memory.topicRisk')}
      >
        {!available ? (
          <EmptyState icon="note-pencil" title={t('memory.noContext')} />
        ) : !state ? (
          <EmptyState
            icon="note-pencil"
            title={error ? t('memory.notesError') : t('memory.notesLoading')}
          />
        ) : notes.length === 0 ? (
          <EmptyState
            icon="note-pencil"
            title={t('memory.noNotes')}
            description={t('memory.noNotesHint')}
          />
        ) : (
          notes.map((file) => (
            <SettingRow
              key={file.path}
              align="start"
              title={file.path}
              description={t('memory.fileSize', {
                lines: formatCount(file.lines),
                bytes: formatCount(file.bytes),
              })}
              control={
                <span className="flex items-center gap-2">
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => openNote(file)}>
                    {t('memory.edit')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    leadingIcon="trash"
                    onClick={() => {
                      setError('');
                      setPendingDelete(file.path);
                    }}
                  >
                    {t('memory.delete')}
                  </Button>
                </span>
              }
            />
          ))
        )}
      </SettingSection>

      <ModalDialog
        open={Boolean(noteEdit)}
        onOpenChange={(open) => {
          if (!open) setNoteEdit(undefined);
        }}
        title={noteEdit ? t('memory.noteTitle', { path: noteEdit.path }) : t('memory.editTopic')}
        description={t('memory.noteHint')}
        width="lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => setNoteEdit(undefined)}>
              {t('memory.cancel')}
            </Button>
            <Button
              variant="solid"
              disabled={busy || (noteEdit?.truncated ?? false)}
              onClick={saveNote}
            >
              {t('memory.saveNote')}
            </Button>
          </>
        }
      >
        {noteEdit ? (
          <div className="kpbl-settings-stack">
            {noteEdit.truncated ? (
              <p className="kpbl-field-hint" role="alert">
                {t('memory.tooLarge')}
              </p>
            ) : null}
            <TextArea
              aria-label={t('memory.editPath', { path: noteEdit.path })}
              rows={16}
              mono
              value={noteEdit.content}
              disabled={noteEdit.truncated}
              onValueChange={(content) => setNoteEdit({ ...noteEdit, content })}
            />
            {errorFeedback}
          </div>
        ) : null}
      </ModalDialog>

      <MemoryCreateNoteDialog
        open={newNoteOpen}
        name={newNoteName}
        content={newNoteContent}
        busy={busy}
        error={error}
        onOpenChange={(open) => {
          setNewNoteOpen(open);
          if (!open) setError('');
        }}
        onNameChange={setNewNoteName}
        onContentChange={setNewNoteContent}
        onCreate={createNote}
      />

      <MemoryDangerDialogs
        confirmOverwrite={confirmOverwrite}
        overwriteLines={formatCount(state?.lines ?? 0)}
        overwriteBytes={formatCount(state?.bytes ?? 0)}
        pendingFile={
          pendingFile
            ? {
                path: pendingFile.path,
                lines: formatCount(pendingFile.lines),
                bytes: formatCount(pendingFile.bytes),
              }
            : undefined
        }
        busy={busy}
        errorFeedback={errorFeedback}
        onCloseOverwrite={closeOverwrite}
        onConfirmOverwrite={() => saveIndex(true)}
        onCloseDelete={closeDelete}
        onConfirmDelete={deleteNote}
      />
    </div>
  );
}
