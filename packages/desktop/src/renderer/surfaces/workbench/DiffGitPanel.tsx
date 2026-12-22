import { useCallback, useEffect, useRef, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import { requestConfirm } from '../../stores/index.js';
import {
  Badge,
  Button,
  EmptyState,
  IconButton,
  MiddleTruncate,
  Select,
  type SelectOption,
  TextField,
} from '../../ui/index.js';
import { GitCommitForm } from './GitCommitForm.js';

/** `DiffGitPanel` 入参契约：在工作台「变更」标签内提供暂存、丢弃确认、切分支、新建分支与 AI 写提交信息草稿。 */
export interface DiffGitPanelProps {
  readonly workspaceId: string;
  readonly worktreeId?: string;
  readonly sessionKey?: string;
}

/**
 * 右侧工作台轻量化 Git 操作面板：
 * - 丢弃未暂存或未跟踪文件前强制经 `ConfirmDeck` 二次确认；
 * - ✨ AI 生成提交信息仅填充草稿输入框，必须由用户主动点击「提交」才会调用 `git.commit`。
 */
export function DiffGitPanel({ workspaceId, worktreeId, sessionKey }: DiffGitPanelProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [status, setStatus] = useState<Output<'git.status'> | null>(null);
  const [branches, setBranches] = useState<Output<'git.branches'> | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');
  const [newBranchName, setNewBranchName] = useState('');
  const [showNewBranch, setShowNewBranch] = useState(false);
  const [feedback, setFeedback] = useState<{
    readonly tone: 'success' | 'danger';
    readonly text: string;
  } | null>(null);

  const draftRevision = useRef(0);
  const requestSeqRef = useRef(0);

  const runChunkedPaths = async (
    paths: readonly string[],
    fn: (chunk: readonly string[]) => Promise<void>,
  ) => {
    const CHUNK = 500;
    for (let i = 0; i < paths.length; i += CHUNK) {
      await fn(paths.slice(i, i + CHUNK));
    }
  };

  const refresh = useCallback(async () => {
    const gitApi = typeof window !== 'undefined' ? window.kapibala?.git : undefined;
    if (!gitApi) return;
    const seq = ++requestSeqRef.current;
    setLoading(true);
    try {
      const [nextStatus, nextBranches] = await Promise.all([
        gitApi.status(workspaceId, worktreeId),
        gitApi.branches(workspaceId, worktreeId),
      ]);
      if (seq !== requestSeqRef.current) return;
      setStatus(nextStatus);
      setBranches(nextBranches);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setFeedback({
        tone: 'danger',
        text:
          err instanceof Error
            ? err.message
            : isEn
              ? 'Failed to load Git status'
              : '读取 Git 状态失败',
      });
    } finally {
      if (seq === requestSeqRef.current) setLoading(false);
    }
  }, [isEn, workspaceId, worktreeId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const runAction = async (fn: () => Promise<void>, successText?: string) => {
    draftRevision.current++;
    setBusy(true);
    setFeedback(null);
    try {
      await fn();
      if (successText) setFeedback({ tone: 'success', text: successText });
      await refresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        text: err instanceof Error ? err.message : isEn ? 'Git action failed' : 'Git 操作失败',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDiscard = async (filePath: string, untracked: boolean) => {
    const confirmed = await requestConfirm({
      sessionKey,
      title: isEn ? 'Discard file changes?' : '确认丢弃文件改动？',
      description: isEn
        ? `This will permanently discard local changes in ${filePath}.`
        : `将永久丢弃 ${filePath} 中的未暂存改动（未跟踪文件将被删除），不可撤销。`,
      confirmLabel: isEn ? 'Discard' : '确认丢弃',
      cancelLabel: isEn ? 'Cancel' : '取消',
    });
    if (!confirmed) return;
    await runAction(
      () =>
        window.kapibala!.git.discard({
          workspaceId,
          worktreeId,
          items: [{ path: filePath, untracked }],
        }),
      isEn ? `Discarded ${filePath}` : `已丢弃 ${filePath}`,
    );
  };

  const handleDraftCommit = async () => {
    const gitApi = window.kapibala?.git;
    if (!gitApi || drafting || !status) return;
    const revision = ++draftRevision.current;
    setDrafting(true);
    setFeedback(null);
    try {
      const hasStaged = Boolean(status?.files.some((f) => f.staged));
      const res = await gitApi.draftCommitMessage({
        workspaceId,
        worktreeId,
        scope: hasStaged ? 'staged' : 'all',
      });
      if (revision !== draftRevision.current) return;
      const latest = await gitApi.status(workspaceId, worktreeId);
      if (revision !== draftRevision.current) return;
      if (latest.indexVersion !== status?.indexVersion || latest.branch !== status.branch) {
        await refresh();
        setFeedback({
          tone: 'danger',
          text: isEn ? 'Git state changed. Draft again.' : 'Git 状态已变化，请重新生成。',
        });
        return;
      }
      if (res.message) {
        setCommitMessage(res.message);
      } else {
        setFeedback({
          tone: 'danger',
          text: isEn
            ? 'No changes available to draft a commit message.'
            : '当前没有可用于生成提交信息的变更。',
        });
      }
    } catch (err) {
      setFeedback({
        tone: 'danger',
        text:
          err instanceof Error
            ? err.message
            : isEn
              ? 'Failed to draft message'
              : '生成提交信息失败',
      });
    } finally {
      setDrafting(false);
    }
  };

  const handleCommit = async () => {
    const trimmed = commitMessage.trim();
    if (!trimmed || !status?.indexVersion || status.truncated) return;
    const { indexVersion, branch } = status;
    await runAction(async () => {
      const res = await window.kapibala!.git.commit({
        workspaceId,
        worktreeId,
        branch,
        indexVersion,
        message: trimmed,
      });
      setCommitMessage('');
      setFeedback({
        tone: 'success',
        text: isEn ? `Committed ${res.hash}` : `已提交 ${res.hash}`,
      });
    });
  };

  const branchOptions: SelectOption<string>[] = (branches?.branches ?? []).map((b) => ({
    value: b,
    label: b,
  }));

  if (loading && !status) {
    return (
      <EmptyState icon="spinner" title={isEn ? 'Loading Git status…' : '正在读取 Git 状态…'} />
    );
  }

  if (status && !status.isGitRepo) {
    return (
      <EmptyState
        icon="git-branch"
        title={isEn ? 'Not a Git repository' : '当前目录不是 Git 仓库'}
        description={
          isEn
            ? 'Open a Git workspace to stage files, switch branches, and commit changes.'
            : '打开 Git 仓库项目后，可在此直接暂存、切换分支与提交改动。'
        }
      />
    );
  }

  const stagedFiles = (status?.files ?? []).filter((f) => f.staged);
  const unstagedFiles = (status?.files ?? []).filter((f) => f.unstaged);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      {status?.truncated ? (
        <div role="alert" className="kpbl-wb-banner">
          {isEn
            ? 'Incomplete file list. Bulk operations and commit are disabled.'
            : '文件列表不完整，已禁用批量操作与提交。'}
        </div>
      ) : null}
      {feedback ? (
        <output data-tone={feedback.tone} className="kpbl-wb-banner">
          <span>{feedback.text}</span>
        </output>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {branchOptions.length > 0 ? (
            <Select
              size="xs"
              aria-label={isEn ? 'Switch branch' : '切换分支'}
              value={branches?.current ?? status?.branch ?? ''}
              options={branchOptions}
              disabled={busy}
              onValueChange={(nextBranch) => {
                if (nextBranch && nextBranch !== branches?.current) {
                  void runAction(
                    () =>
                      window.kapibala!.git.checkout({
                        workspaceId,
                        worktreeId,
                        branch: nextBranch,
                      }),
                    isEn ? `Switched to ${nextBranch}` : `已切换至分支 ${nextBranch}`,
                  );
                }
              }}
            />
          ) : (
            <Badge icon="git-branch">{status?.branch || 'HEAD'}</Badge>
          )}
          {status && (status.ahead > 0 || status.behind > 0) ? (
            <Badge>{`↑${status.ahead} ↓${status.behind}`}</Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            leadingIcon="plus"
            disabled={busy}
            onClick={() => setShowNewBranch((prev) => !prev)}
          >
            {isEn ? 'New Branch' : '新建分支'}
          </Button>
          <IconButton
            size="xs"
            icon="arrow-clockwise"
            aria-label={isEn ? 'Refresh Git status' : '刷新 Git 状态'}
            disabled={loading || busy}
            onClick={() => void refresh()}
          />
        </div>
      </div>

      {showNewBranch ? (
        <div className="flex items-center gap-2">
          <TextField
            containerClassName="flex-1"
            placeholder={isEn ? 'feat/my-branch' : '输入新分支名，如 feat/my-branch'}
            value={newBranchName}
            onValueChange={setNewBranchName}
          />
          <Button
            size="xs"
            variant="solid"
            disabled={busy || !newBranchName.trim()}
            onClick={() => {
              const name = newBranchName.trim();
              void runAction(
                async () => {
                  await window.kapibala!.git.createBranch({
                    workspaceId,
                    worktreeId,
                    branch: name,
                  });
                  setNewBranchName('');
                  setShowNewBranch(false);
                },
                isEn ? `Created branch ${name}` : `已创建并切换至 ${name}`,
              );
            }}
          >
            {isEn ? 'Create' : '创建'}
          </Button>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between text-xs text-[var(--kpbl-ink-subtle)]">
          <span>{isEn ? `Staged (${stagedFiles.length})` : `已暂存（${stagedFiles.length}）`}</span>
          {stagedFiles.length > 0 && !status?.truncated ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void runAction(() =>
                  runChunkedPaths(
                    stagedFiles.map((f) => f.path),
                    (chunk) =>
                      window.kapibala!.git.unstage({ workspaceId, worktreeId, paths: [...chunk] }),
                  ),
                )
              }
            >
              {isEn ? 'Unstage All' : '全部取消暂存'}
            </Button>
          ) : null}
        </div>
        {stagedFiles.map((file) => (
          <div
            key={`staged:${file.path}`}
            className="flex items-center justify-between gap-2 rounded border border-[var(--kpbl-border-subtle)] px-2 py-1 text-xs"
          >
            <MiddleTruncate text={file.path} mono maxChars={44} />
            <IconButton
              size="xs"
              icon="x"
              aria-label={`${isEn ? 'Unstage' : '取消暂存'} ${file.path}`}
              disabled={busy}
              onClick={() =>
                void runAction(() =>
                  window.kapibala!.git.unstage({ workspaceId, worktreeId, paths: [file.path] }),
                )
              }
            />
          </div>
        ))}

        <div className="mt-1 flex items-center justify-between text-xs text-[var(--kpbl-ink-subtle)]">
          <span>
            {isEn ? `Changes (${unstagedFiles.length})` : `未暂存改动（${unstagedFiles.length}）`}
          </span>
          {unstagedFiles.length > 0 && !status?.truncated ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void runAction(() =>
                  runChunkedPaths(
                    unstagedFiles.map((f) => f.path),
                    (chunk) =>
                      window.kapibala!.git.stage({ workspaceId, worktreeId, paths: [...chunk] }),
                  ),
                )
              }
            >
              {isEn ? 'Stage All' : '全部暂存'}
            </Button>
          ) : null}
        </div>
        {unstagedFiles.map((file) => (
          <div
            key={`unstaged:${file.path}`}
            className="flex items-center justify-between gap-2 rounded border border-[var(--kpbl-border-subtle)] px-2 py-1 text-xs"
          >
            <MiddleTruncate text={file.path} mono maxChars={40} />
            <span className="inline-flex items-center gap-1">
              <IconButton
                size="xs"
                icon="plus"
                aria-label={`${isEn ? 'Stage' : '暂存'} ${file.path}`}
                disabled={busy}
                onClick={() =>
                  void runAction(() =>
                    window.kapibala!.git.stage({ workspaceId, worktreeId, paths: [file.path] }),
                  )
                }
              />
              <IconButton
                size="xs"
                icon="arrow-bend-down-left"
                aria-label={`${isEn ? 'Discard' : '丢弃'} ${file.path}`}
                disabled={busy}
                onClick={() => void handleDiscard(file.path, file.status === 'untracked')}
              />
            </span>
          </div>
        ))}
      </div>

      <GitCommitForm
        isEn={isEn}
        busy={busy}
        canDraft={!!status?.files.some((f) => f.status !== 'untracked')}
        drafting={drafting}
        count={stagedFiles.length}
        incomplete={!status?.indexVersion || status.truncated}
        commitMessage={commitMessage}
        setCommitMessage={(value) => {
          draftRevision.current++;
          setCommitMessage(value);
        }}
        handleDraftCommit={handleDraftCommit}
        handleCommit={handleCommit}
      />
    </div>
  );
}
