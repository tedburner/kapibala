import { useEffect, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { Badge, Button, Select } from '../../ui/index.js';

/** 文件状态可独立使用。分支按需分页，刷新后丢弃旧页的迟到响应，加载失败仍显示当前分支。 */
export function GitBranchPicker({
  workspaceId,
  worktreeId,
  status,
  busy,
  isEn,
  onSwitch,
}: {
  workspaceId: string;
  worktreeId?: string;
  status: Output<'git.status'>;
  busy: boolean;
  isEn: boolean;
  onSwitch: (branch: string) => void;
}) {
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Output<'git.branches'>>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setPage(undefined);
    setFailed(false);
    void window.kapibala.git.branches(workspaceId, worktreeId, offset).then(
      (next) => {
        if (active) setPage(next);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [workspaceId, worktreeId, offset]);

  const current = page?.current || status.branch || 'HEAD';
  const next = page?.nextOffset;
  return (
    <>
      {page?.branches.length ? (
        <Select
          size="xs"
          aria-label={isEn ? 'Switch branch' : '切换分支'}
          value={current}
          placeholder={current}
          options={page.branches.map((b) => ({ value: b, label: b }))}
          disabled={busy}
          onValueChange={(branch) => {
            if (branch && branch !== current) onSwitch(branch);
          }}
        />
      ) : (
        <Badge icon="git-branch">{current}</Badge>
      )}
      {offset > 0 && (
        <Button size="xs" variant="ghost" disabled={busy} onClick={() => setOffset(0)}>
          {isEn ? 'First branches' : '分支首页'}
        </Button>
      )}
      {next !== undefined && (
        <Button size="xs" variant="ghost" disabled={busy} onClick={() => setOffset(next)}>
          {isEn ? 'More branches' : '下一页分支'}
        </Button>
      )}
      {failed && <span role="alert">{isEn ? 'Branch list unavailable' : '分支列表加载失败'}</span>}
    </>
  );
}
