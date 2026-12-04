import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import {
  Badge,
  Button,
  EmptyState,
  ModalDialog,
  SettingRow,
  SettingSection,
  TextArea,
  TextField,
} from '../../ui/index.js';

/** `MemoryPage` 入参契约：查看与维护用户主目录下按项目哈希隔离的 `MEMORY.md`。 */
export interface MemoryPageProps {
  readonly active?: boolean;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly hostDown?: boolean;
  readonly report?: (message: string) => void;
}

type MemoryState = Output<'memory.state'>;
type MemoryFile = MemoryState['files'][number];

/** 页面侧只校验单层 Markdown 文件名；目录穿越与绝对路径仍由宿主存储层二次拒绝。 */
const NOTE_NAME_RE = /^[A-Za-z0-9._-]+\.md$/;
const INDEX_PATH = 'MEMORY.md';

function formatCount(value: number): string {
  return value.toLocaleString('zh-CN');
}

function usageTone(used: number, limit: number): 'neutral' | 'warning' {
  return used > limit ? 'warning' : 'neutral';
}

/** 壳内设置中心「记忆」独立设置页（M4 记忆管理面板）。 */
export function MemoryPage({
  active = true,
  workspaceId,
  sessionId,
  hostDown = false,
  report,
}: MemoryPageProps) {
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
  const [error, setError] = useState('');

  const available = Boolean(workspaceId) && !hostDown;

  const scope = useMemo(
    () => ({ workspaceId: workspaceId ?? '', ...(sessionId ? { sessionId } : {}) }),
    [workspaceId, sessionId],
  );

  const load = useCallback(() => {
    if (!workspaceId || hostDown || typeof window === 'undefined' || !window.kapibala) return;
    void window.kapibala.memory
      .state(workspaceId, sessionId)
      .then((value) => {
        setState(value);
        setDraft(value.content);
        setError('');
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : '读取项目记忆失败。';
        setError(message);
        report?.(message);
      });
  }, [hostDown, report, sessionId, workspaceId]);

  useEffect(() => {
    if (active) load();
  }, [active, load]);

  const notes = useMemo(
    () => (state ? state.files.filter((file) => file.path !== state.path) : []),
    [state],
  );

  function fail(err: unknown, fallback: string): void {
    const message = err instanceof Error ? err.message : fallback;
    setError(message);
    report?.(message);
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
      .write({ ...scope, content: draft })
      .then(() => {
        setCreating(false);
        setConfirmOverwrite(false);
        load();
      })
      .catch((err: unknown) => fail(err, '保存 MEMORY.md 失败。'))
      .finally(() => setBusy(false));
  }

  function openNote(file: MemoryFile): void {
    if (!available) return;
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
      .catch((err: unknown) => fail(err, '读取主题笔记失败。'))
      .finally(() => setBusy(false));
  }

  function saveNote(): void {
    if (!noteEdit || busy) return;
    setBusy(true);
    void window.kapibala.memory
      .write({ ...scope, path: noteEdit.path, content: noteEdit.content })
      .then(() => {
        setNoteEdit(undefined);
        load();
      })
      .catch((err: unknown) => fail(err, '保存主题笔记失败。'))
      .finally(() => setBusy(false));
  }

  function createNote(): void {
    const raw = newNoteName.trim();
    const path = raw.endsWith('.md') ? raw : `${raw}.md`;
    if (!NOTE_NAME_RE.test(path) || path.toLowerCase() === INDEX_PATH.toLowerCase()) {
      setError('主题笔记不能占用主索引名 MEMORY.md；文件名只允许字母、数字、点、下划线与短横线。');
      return;
    }
    if (busy) return;
    setBusy(true);
    void window.kapibala.memory
      .write({ ...scope, path, content: newNoteContent })
      .then(() => {
        setNewNoteOpen(false);
        setNewNoteName('');
        setNewNoteContent('');
        load();
      })
      .catch((err: unknown) => fail(err, '创建主题笔记失败。'))
      .finally(() => setBusy(false));
  }

  function deleteNote(): void {
    if (!pendingDelete || busy) return;
    setBusy(true);
    void window.kapibala.memory
      .write({ ...scope, path: pendingDelete, delete: true })
      .then(() => {
        setPendingDelete(undefined);
        if (noteEdit?.path === pendingDelete) setNoteEdit(undefined);
        load();
      })
      .catch((err: unknown) => fail(err, '删除主题笔记失败。'))
      .finally(() => setBusy(false));
  }

  const editable = Boolean(state?.exists) || creating;
  const pendingFile = state?.files.find((file) => file.path === pendingDelete);

  return (
    <div className="kpbl-settings-stack">
      <SettingSection
        title="项目持久化记忆（MEMORY.md）"
        description="记忆保存在用户主目录 `~/.kapibala/projects/<project-key>/memory/`，零 Git 污染且同一仓库全部 Worktree 共享；主索引强制 200 行 / 25 KB 双上限注入。"
        actions={
          <Button
            variant="outline"
            size="sm"
            disabled={!available || busy}
            leadingIcon="plus"
            onClick={() => setNewNoteOpen(true)}
          >
            新建主题笔记
          </Button>
        }
      >
        {!available ? (
          <EmptyState
            icon="brain"
            title={workspaceId ? '宿主未连接' : '暂无可用工作区上下文'}
            description="连接宿主并打开已信任项目后，即可查看与维护项目持久记忆。"
          />
        ) : !state ? (
          <EmptyState icon="brain" title="正在读取项目记忆…" />
        ) : !state.exists && !creating ? (
          <EmptyState
            icon="brain"
            title="当前项目尚未创建 MEMORY.md"
            description="记忆文件只会在显式保存后创建；主题笔记可独立存在，由主索引按需引用。"
            action={
              <Button variant="solid" size="sm" onClick={() => setCreating(true)}>
                创建 MEMORY.md
              </Button>
            }
          />
        ) : (
          <>
            <SettingRow
              align="start"
              title="注入水位"
              description={`${formatCount(state.lines)} / ${formatCount(state.maxLines)} 行 · ${formatCount(state.bytes)} / ${formatCount(state.maxBytes)} 字节`}
              control={
                <span className="flex flex-wrap items-center gap-1">
                  <Badge tone={usageTone(state.lines, state.maxLines)}>
                    {state.lines > state.maxLines ? '行数超限' : '行数正常'}
                  </Badge>
                  <Badge tone={usageTone(state.bytes, state.maxBytes)}>
                    {state.bytes > state.maxBytes ? '字节超限' : '字节正常'}
                  </Badge>
                </span>
              }
            />
            {state.truncated ? (
              <SettingRow
                align="start"
                title="主索引已按注入预算截断"
                description="编辑区只展示前 200 行 / 25 KB，直接保存会覆盖完整原文。建议先把长内容拆分到主题笔记；确需覆盖时会再要求一次确认。"
              />
            ) : null}
            <SettingRow align="start" title={`编辑 ${state.path}`}>
              <div className="kpbl-settings-stack">
                <TextArea
                  aria-label="编辑 MEMORY.md"
                  rows={14}
                  mono
                  value={draft}
                  disabled={busy}
                  onValueChange={setDraft}
                />
                <div className="flex items-center gap-2">
                  <Button variant="solid" size="sm" disabled={busy} onClick={() => saveIndex()}>
                    保存 MEMORY.md
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => setDraft(state.content)}
                  >
                    重置
                  </Button>
                </div>
              </div>
            </SettingRow>
          </>
        )}
        {error ? <SettingRow align="start" title="操作失败" description={error} /> : null}
      </SettingSection>

      <SettingSection
        title="主题笔记"
        description="主题笔记常驻磁盘但不常驻主上下文，由 MEMORY.md 引用并按需读取；删除不可撤销。"
      >
        {!available ? (
          <EmptyState icon="note-pencil" title="暂无可用工作区上下文" />
        ) : !state ? (
          <EmptyState icon="note-pencil" title="正在读取主题笔记…" />
        ) : notes.length === 0 ? (
          <EmptyState
            icon="note-pencil"
            title="暂无主题笔记"
            description="新建 `.md` 笔记拆分长记忆，避免主索引超出 200 行 / 25 KB 注入预算。"
          />
        ) : (
          notes.map((file) => (
            <SettingRow
              key={file.path}
              align="start"
              title={file.path}
              description={`${formatCount(file.lines)} 行 · ${formatCount(file.bytes)} 字节`}
              control={
                <span className="flex items-center gap-2">
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => openNote(file)}>
                    编辑
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    leadingIcon="trash"
                    onClick={() => setPendingDelete(file.path)}
                  >
                    删除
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
        title={noteEdit ? `编辑主题笔记 · ${noteEdit.path}` : '编辑主题笔记'}
        description="正文按原样原子写回；含明显密钥模式的内容会被宿主拒绝。"
        width="lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => setNoteEdit(undefined)}>
              取消
            </Button>
            <Button
              variant="solid"
              disabled={busy || (noteEdit?.truncated ?? false)}
              onClick={saveNote}
            >
              保存笔记
            </Button>
          </>
        }
      >
        {noteEdit ? (
          <div className="kpbl-settings-stack">
            {noteEdit.truncated ? (
              <p className="kpbl-field-hint" role="alert">
                笔记超过 64 KiB
                读取上限，仅展示截断内容；为避免覆盖完整原文，请先在外部拆分后再编辑。
              </p>
            ) : null}
            <TextArea
              aria-label={`编辑 ${noteEdit.path}`}
              rows={16}
              mono
              value={noteEdit.content}
              disabled={noteEdit.truncated}
              onValueChange={(content) => setNoteEdit({ ...noteEdit, content })}
            />
          </div>
        ) : null}
      </ModalDialog>

      <ModalDialog
        open={newNoteOpen}
        onOpenChange={setNewNoteOpen}
        title="新建主题笔记"
        description="文件名只允许单层 Markdown（字母、数字、点、下划线、短横线），默认追加 `.md`。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setNewNoteOpen(false)}>
              取消
            </Button>
            <Button variant="solid" disabled={busy || !newNoteName.trim()} onClick={createNote}>
              创建笔记
            </Button>
          </>
        }
      >
        <div className="kpbl-settings-stack">
          <TextField
            label="文件名"
            placeholder="例如 deployment-notes.md"
            mono
            value={newNoteName}
            onValueChange={setNewNoteName}
          />
          <TextArea
            label="正文"
            rows={10}
            mono
            value={newNoteContent}
            onValueChange={setNewNoteContent}
          />
        </div>
      </ModalDialog>

      <ModalDialog
        open={confirmOverwrite}
        onOpenChange={setConfirmOverwrite}
        title="覆盖超出预算的 MEMORY.md？"
        description={`当前磁盘水位 ${formatCount(state?.lines ?? 0)} 行 / ${formatCount(state?.bytes ?? 0)} 字节，编辑区只包含前 200 行 / 25 KB。`}
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirmOverwrite(false)}>
              取消
            </Button>
            <Button variant="solid" disabled={busy} onClick={() => saveIndex(true)}>
              确认覆盖
            </Button>
          </>
        }
      >
        <p className="kpbl-field-hint">
          确认后会用编辑区中的截断内容整体覆盖磁盘原文，超出部分无法恢复。
        </p>
      </ModalDialog>

      <ModalDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(undefined);
        }}
        title="删除主题笔记？"
        description={
          pendingFile
            ? `将永久删除 ${pendingFile.path}（${formatCount(pendingFile.lines)} 行 / ${formatCount(pendingFile.bytes)} 字节），此操作不可撤销。`
            : undefined
        }
        footer={
          <>
            <Button variant="outline" onClick={() => setPendingDelete(undefined)}>
              取消
            </Button>
            <Button variant="solid" disabled={busy} onClick={deleteNote}>
              确认删除
            </Button>
          </>
        }
      >
        <p className="kpbl-field-hint">删除后如需恢复，只能重新创建同名笔记。</p>
      </ModalDialog>
    </div>
  );
}
