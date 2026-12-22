import type {
  ViewCheckpointItem,
  ViewFileDiff,
  ViewMergePreview,
} from '@kiturone/kapibala-host/view-model';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ThreadWorktreeBinding } from '../../adapters/index.js';
import { useI18n } from '../../i18n.js';
import {
  cancelConfirmsForSession,
  formatAnnotationsForComposer,
  requestConfirm,
  useDiffAnnotationStore,
  useSessionStore,
  useWorkspaceStore,
} from '../../stores/index.js';
import {
  Badge,
  Button,
  EmptyState,
  MiddleTruncate,
  Segmented,
  type SegmentedOption,
  Select,
  type SelectOption,
} from '../../ui/index.js';
import { DiffGitPanel } from './DiffGitPanel.js';
import { DiffPatchViewport } from './DiffPatchViewport.js';
import {
  type ApplyWorktreeMergeResult,
  type DiffRestoreTarget,
  DiffWorktreePanel,
  type RestoreCheckpointResult,
  formatRestoreSuccessMessage,
} from './DiffWorktreePanel.js';
import { buildConflictConfirmInput, buildSessionRevertConfirmInput } from './diff-confirm.js';
import { resolveDiffStatusBadge } from './diff-parser.js';

/** `DiffTab` 四档对比范围：会话累计、指定轮次检查点、受管工作树基线分支，或工作区 Git 提交面板。 */
export type DiffScopeMode = 'session' | 'checkpoint' | 'worktree_base' | 'git';

/** `DiffTab` 行对比布局模式：统一单列（Unified）与左右并排（Split）。 */
export type DiffViewMode = 'unified' | 'split';

/**
 * `DiffTab` 入参契约（`tab[name="变更"]`）：
 * 统一承载 Shadow Git 检查点真实磁盘 Diff、归因路径冲突预检回滚以及 Git Worktree 本地合并审阅。
 */
export interface DiffTabProps {
  /** 归属会话键：供 ConfirmDeck 按会话隔离破坏性确认，并在卸载/切换会话时自动清理。 */
  readonly sessionKey?: string;
  /** 归属工作区 ID：供轻量化 Git 面板执行状态/暂存/分支/提交；缺省时回退当前激活工作区。 */
  readonly workspaceId?: string;
  readonly files?: readonly ViewFileDiff[];
  readonly checkpoints?: readonly ViewCheckpointItem[];
  readonly worktree?: ThreadWorktreeBinding;
  readonly isExternalSession?: boolean;
  readonly defaultScope?: DiffScopeMode;
  readonly selectedScope?: DiffScopeMode;
  readonly selectedCheckpointOrdinal?: number;
  readonly selectedFilePath?: string;
  readonly defaultViewMode?: DiffViewMode;
  readonly loading?: boolean;
  readonly error?: string;
  readonly initialRestoreConflicts?: readonly string[];
  readonly initialMergeConflicts?: readonly string[];
  readonly mergePreview?: ViewMergePreview | null;
  readonly onScopeChange?: (scope: DiffScopeMode, checkpointOrdinal?: number) => void;
  readonly onSelectCheckpoint?: (ordinal: number) => void;
  readonly onSelectFile?: (path: string) => void;
  readonly onRestoreCheckpoint?: (
    targetOrdinal: number,
    force?: boolean,
  ) => Promise<RestoreCheckpointResult> | RestoreCheckpointResult;
  readonly onPreviewMerge?: (
    worktreeId: string,
  ) => Promise<ViewMergePreview | null> | ViewMergePreview | null;
  readonly onApplyMerge?: (params: {
    readonly worktreeId: string;
    readonly previewToken: string;
    readonly commitMessage?: string;
  }) => Promise<ApplyWorktreeMergeResult> | ApplyWorktreeMergeResult;
  readonly onResolveConflictWithAgent?: (prompt: string) => void;
}

/**
 * 右侧工作台「变更」标签页：
 * 支持三档范围切换、Unified/Split 视图切换、手动修改冲突确认还原与受管工作树冲突隔离合并。
 */
export function DiffTab({
  sessionKey,
  workspaceId: propWorkspaceId,
  files = [],
  checkpoints = [],
  worktree,
  isExternalSession = false,
  defaultScope = 'session',
  selectedScope,
  selectedCheckpointOrdinal,
  selectedFilePath,
  defaultViewMode = 'unified',
  loading = false,
  error,
  initialRestoreConflicts = [],
  initialMergeConflicts = [],
  mergePreview,
  onScopeChange,
  onSelectCheckpoint,
  onSelectFile,
  onRestoreCheckpoint,
  onPreviewMerge,
  onApplyMerge,
  onResolveConflictWithAgent,
}: DiffTabProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const resolvedWorkspaceId = propWorkspaceId ?? activeWorkspaceId ?? undefined;
  const hasLocalGitApi = typeof window !== 'undefined' && Boolean(window.kapibala?.git);
  const sessionAnnotations = useDiffAnnotationStore((s) =>
    sessionKey ? s.bySession[sessionKey] : undefined,
  );
  const clearSessionAnnotations = useDiffAnnotationStore((s) => s.clearSessionAnnotations);
  const [internalScope, setInternalScope] = useState<DiffScopeMode>(defaultScope);
  const [viewMode, setViewMode] = useState<DiffViewMode>(defaultViewMode);
  const [internalOrdinal, setInternalOrdinal] = useState<number | undefined>(
    () => selectedCheckpointOrdinal ?? checkpoints.at(-1)?.ordinal,
  );
  const [internalPath, setInternalPath] = useState<string | undefined>(() => selectedFilePath);
  const [restoring, setRestoring] = useState(false);
  const [restoreFeedback, setRestoreFeedback] = useState<{
    readonly tone: 'success' | 'danger';
    readonly text: string;
  } | null>(null);
  /** 挂载期一次性种子：外部会话可能带着预知冲突清单打开（见 `initialRestoreConflicts`），消费后清空防重放。 */
  const conflictSeedRef = useRef(initialRestoreConflicts);

  useEffect(() => {
    if (selectedFilePath) setInternalPath(selectedFilePath);
  }, [selectedFilePath]);
  useEffect(() => {
    if (selectedCheckpointOrdinal !== undefined) setInternalOrdinal(selectedCheckpointOrdinal);
  }, [selectedCheckpointOrdinal]);

  const activeScope = selectedScope ?? internalScope;
  const preferredOrdinal = selectedCheckpointOrdinal ?? internalOrdinal;
  const activeOrdinal =
    preferredOrdinal !== undefined && checkpoints.some((cp) => cp.ordinal === preferredOrdinal)
      ? preferredOrdinal
      : checkpoints.at(-1)?.ordinal;

  const scopeOptions = useMemo<readonly SegmentedOption<DiffScopeMode>[]>(
    () => [
      { value: 'session', label: t('diff.scopeSession') },
      { value: 'checkpoint', label: t('diff.scopeCheckpoint'), disabled: checkpoints.length === 0 },
      ...(worktree
        ? [{ value: 'worktree_base' as const, label: t('diff.scopeWorktreeBase') }]
        : []),
      ...(resolvedWorkspaceId && hasLocalGitApi ? [{ value: 'git' as const, label: 'Git' }] : []),
    ],
    [checkpoints.length, hasLocalGitApi, resolvedWorkspaceId, t, worktree],
  );
  const viewModeOptions = useMemo<readonly SegmentedOption<DiffViewMode>[]>(
    () => [
      { value: 'unified', label: t('diff.viewUnified') },
      { value: 'split', label: t('diff.viewSplit'), icon: 'split-horizontal' },
    ],
    [t],
  );
  const checkpointOptions = useMemo<readonly SelectOption<string>[]>(
    () =>
      checkpoints.map((cp) => {
        const ordLabel = t('diff.checkpointOption', { ordinal: cp.ordinal });
        return {
          value: String(cp.ordinal),
          label: cp.label ? `${ordLabel} · ${cp.label}` : ordLabel,
          badge: `+${cp.additions} −${cp.deletions}`,
        };
      }),
    [checkpoints, t],
  );

  useEffect(() => {
    if (selectedFilePath) setInternalPath(selectedFilePath);
  }, [selectedFilePath]);
  const activeFile = useMemo(
    () => files.find((f) => f.path === (internalPath ?? selectedFilePath)) ?? files[0],
    [files, internalPath, selectedFilePath],
  );
  useEffect(
    () => () => {
      if (sessionKey) cancelConfirmsForSession(sessionKey);
    },
    [sessionKey],
  );

  /** 「撤销全部会话变更」的二次复核走输入框上方 ConfirmDeck；等待决策期间持锁防重复入队。 */
  const confirmSessionRevertFlow = async (): Promise<void> => {
    if (restoring) return;
    setRestoring(true);
    let confirmed = false;
    try {
      confirmed = await requestConfirm(
        buildSessionRevertConfirmInput(t, checkpoints.length, sessionKey),
      );
    } finally {
      if (!confirmed) setRestoring(false);
    }
    if (confirmed) void executeRestore({ scope: 'session', targetOrdinal: -1 }, false);
  };

  const executeRestore = async (target: DiffRestoreTarget, force: boolean) => {
    if (!onRestoreCheckpoint) return;
    setRestoring(true);
    setRestoreFeedback(null);
    try {
      const outcome = await onRestoreCheckpoint(target.targetOrdinal, force);
      if (outcome.status === 'conflict') {
        const confirmed = await requestConfirm(
          buildConflictConfirmInput(t, outcome.conflicts, target, sessionKey),
        );
        if (confirmed) await executeRestore(target, true);
        return;
      }
      setRestoreFeedback(
        outcome.status === 'restored'
          ? { tone: 'success', text: formatRestoreSuccessMessage(target, isExternalSession) }
          : { tone: 'danger', text: outcome.message },
      );
    } catch (err) {
      setRestoreFeedback({
        tone: 'danger',
        text: err instanceof Error ? err.message : '还原检查点失败',
      });
    } finally {
      setRestoring(false);
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅消费挂载期种子一次；闭包内 t/executeRestore 为挂载后稳定引用。
  useEffect(() => {
    const conflicts = conflictSeedRef.current;
    if (conflicts.length === 0) return;
    conflictSeedRef.current = [];
    void (async () => {
      const target =
        activeCheckpointTarget ?? ({ scope: 'session', targetOrdinal: -1 } as DiffRestoreTarget);
      const confirmed = await requestConfirm(
        buildConflictConfirmInput(t, conflicts, target, sessionKey),
      );
      if (confirmed) void executeRestore(target, true);
    })();
  }, []);

  const activeCheckpointTarget: DiffRestoreTarget | null =
    activeOrdinal !== undefined
      ? {
          scope: 'checkpoint',
          displayOrdinal: activeOrdinal,
          targetOrdinal: Math.max(-1, activeOrdinal - 1),
        }
      : null;

  return (
    <div className="kpbl-workbench-panel">
      <div className="kpbl-wb-toolbar">
        <div className="kpbl-wb-toolbar-group">
          <Segmented
            aria-label={t('diff.scopeAria')}
            value={activeScope}
            options={scopeOptions}
            onValueChange={(nextScope) => {
              setInternalScope(nextScope);
              onScopeChange?.(nextScope, activeOrdinal);
            }}
          />
          {activeScope === 'checkpoint' && checkpointOptions.length > 0 ? (
            <Select
              aria-label={t('diff.checkpointSelectAria')}
              size="xs"
              value={activeOrdinal !== undefined ? String(activeOrdinal) : undefined}
              options={checkpointOptions}
              onValueChange={(val) => {
                const nextOrd = Number(val);
                setInternalOrdinal(nextOrd);
                onSelectCheckpoint?.(nextOrd);
                onScopeChange?.('checkpoint', nextOrd);
              }}
            />
          ) : null}
        </div>

        <div className="kpbl-wb-toolbar-group">
          <Segmented
            aria-label={t('diff.viewModeAria')}
            value={viewMode}
            options={viewModeOptions}
            onValueChange={setViewMode}
          />
          {onRestoreCheckpoint && activeScope === 'checkpoint' && activeCheckpointTarget ? (
            <Button
              variant="outline"
              size="xs"
              leadingIcon="arrow-bend-down-left"
              loading={restoring}
              onClick={() => void executeRestore(activeCheckpointTarget, false)}
            >
              {t('diff.restoreBtn')}
            </Button>
          ) : null}
          {onRestoreCheckpoint && activeScope === 'session' && checkpoints.length > 0 ? (
            <Button
              variant="outline"
              size="xs"
              leadingIcon="arrow-bend-down-left"
              loading={restoring}
              onClick={() => void confirmSessionRevertFlow()}
            >
              {t('diff.revertSessionBtn')}
            </Button>
          ) : null}
        </div>
      </div>

      {isExternalSession && onRestoreCheckpoint ? (
        <div className="kpbl-wb-banner">
          <span>{t('diff.externalBanner')}</span>
        </div>
      ) : null}

      {restoreFeedback ? (
        <div
          role={restoreFeedback.tone === 'danger' ? 'alert' : 'status'}
          data-tone={restoreFeedback.tone}
          className="kpbl-wb-banner"
        >
          <span>{restoreFeedback.text}</span>
        </div>
      ) : null}

      {worktree ? (
        <DiffWorktreePanel
          key={worktree.id}
          worktree={worktree}
          mergePreview={mergePreview}
          initialConflictFiles={initialMergeConflicts}
          onPreviewMerge={onPreviewMerge}
          onApplyMerge={onApplyMerge}
          onResolveConflictWithAgent={onResolveConflictWithAgent}
        />
      ) : null}

      {error ? (
        <div role="alert" data-tone="danger" className="kpbl-wb-banner">
          <span>{error}</span>
        </div>
      ) : null}

      {activeScope === 'git' && resolvedWorkspaceId && hasLocalGitApi ? (
        <DiffGitPanel workspaceId={resolvedWorkspaceId} sessionKey={sessionKey} />
      ) : loading ? (
        <div className="p-4">
          <EmptyState icon="spinner" title={t('diff.loading')} />
        </div>
      ) : files.length === 0 ? (
        <div className="p-4">
          <EmptyState
            icon="git-diff"
            title={t('diff.emptyTitle')}
            description={t('diff.emptyDesc')}
          />
        </div>
      ) : (
        <>
          <section aria-label={t('diff.fileListAria')} className="kpbl-diff-filelist">
            {files.map((file) => {
              const badge = resolveDiffStatusBadge(file);
              const selected = activeFile?.path === file.path;
              return (
                <button
                  key={file.path}
                  type="button"
                  data-active={selected ? 'true' : undefined}
                  aria-pressed={selected}
                  className="kpbl-diff-file-item"
                  onClick={() => {
                    setInternalPath(file.path);
                    onSelectFile?.(file.path);
                  }}
                >
                  <MiddleTruncate text={file.path} mono maxChars={48} />
                  <Badge tone={badge.tone}>{badge.label}</Badge>
                  <span className="kpbl-diff-counts">
                    <span className="kpbl-diff-stat-add">+{file.additions}</span>
                    <span className="kpbl-diff-stat-del">−{file.deletions}</span>
                  </span>
                </button>
              );
            })}
          </section>

          {activeFile ? (
            <DiffPatchViewport file={activeFile} viewMode={viewMode} sessionKey={sessionKey} />
          ) : null}

          {sessionKey && sessionAnnotations && sessionAnnotations.length > 0 ? (
            <div className="flex items-center justify-between gap-2 border-t border-[var(--kpbl-border-subtle)] bg-[var(--kpbl-bg-subtle)] px-3 py-2 text-xs">
              <span>
                {isEn
                  ? `${sessionAnnotations.length} review note(s) across ${new Set(sessionAnnotations.map((a) => a.filePath)).size} file(s)`
                  : `已添加 ${sessionAnnotations.length} 条审阅批注（${new Set(sessionAnnotations.map((a) => a.filePath)).size} 个文件）`}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => clearSessionAnnotations(sessionKey)}
                >
                  {isEn ? 'Clear' : '清空'}
                </Button>
                <Button
                  size="xs"
                  variant="solid"
                  onClick={() => {
                    const formatted = formatAnnotationsForComposer(sessionAnnotations);
                    if (!formatted.text) return;
                    const suffix = formatted.truncated
                      ? isEn
                        ? '\n\n(Note: some annotations were truncated due to the 24 KiB limit.)'
                        : '\n\n（注：部分批注因超出 24 KiB 上限已截断。）'
                      : '';
                    const payload = `${formatted.text}${suffix}`;
                    const sessionStore = useSessionStore.getState();
                    const prev = sessionStore.draftsByKey[sessionKey] ?? '';
                    const merged = prev.trim() ? `${prev.trim()}\n\n${payload}` : payload;
                    sessionStore.setDraft(sessionKey, merged);
                    clearSessionAnnotations(sessionKey);
                  }}
                >
                  {isEn ? 'Send to Composer' : '发送到输入框'}
                </Button>
              </span>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
