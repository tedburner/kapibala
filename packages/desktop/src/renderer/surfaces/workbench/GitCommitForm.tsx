import { Button } from '../../ui/index.js';

/** 仅完整状态允许提交。生成草稿不锁定编辑器，由父组件按修订号处理迟到结果。 */
export function GitCommitForm({
  isEn,
  busy,
  canDraft,
  drafting,
  count,
  incomplete,
  commitMessage,
  setCommitMessage,
  handleDraftCommit,
  handleCommit,
}: {
  isEn: boolean;
  busy: boolean;
  canDraft: boolean;
  drafting: boolean;
  count: number;
  incomplete: boolean;
  commitMessage: string;
  setCommitMessage: (value: string) => void;
  handleDraftCommit: () => Promise<void>;
  handleCommit: () => Promise<void>;
}) {
  return (
    <div className="mt-2 flex flex-col gap-2 border-t border-[var(--kpbl-border-subtle)] pt-3">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium">{isEn ? 'Commit Message' : '提交信息'}</span>
        <Button
          size="xs"
          variant="ghost"
          leadingIcon="sparkle"
          loading={drafting}
          disabled={busy || !canDraft}
          onClick={() => void handleDraftCommit()}
        >
          {isEn ? 'AI Draft' : 'AI 生成'}
        </Button>
      </div>
      <textarea
        rows={3}
        aria-label={isEn ? 'Commit message' : '提交信息'}
        placeholder={
          isEn
            ? 'Write commit message (or click AI Draft to fill)...'
            : '输入提交信息（或点击「AI 生成」填充草稿，需手动确认提交）…'
        }
        className="w-full rounded border border-[var(--kpbl-border-default)] bg-[var(--kpbl-bg-elevated)] p-2 text-xs text-[var(--kpbl-ink-strong)] outline-none"
        value={commitMessage}
        onChange={(e) => {
          setCommitMessage(e.target.value);
        }}
      />
      <Button
        size="sm"
        variant="solid"
        disabled={busy || incomplete || !commitMessage.trim() || count === 0}
        onClick={() => void handleCommit()}
      >
        {isEn ? `Commit Staged (${count})` : `提交已暂存文件（${count}）`}
      </Button>
    </div>
  );
}
