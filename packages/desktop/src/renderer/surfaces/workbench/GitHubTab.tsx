import { useCallback, useEffect, useRef, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import { Badge, Button } from '../../ui/index.js';

type ProbeResult = Output<'github.probe'>;
type IssueItem = Output<'github.issues'>['items'][number];
type PrItem = Output<'github.prs'>['items'][number];

/** GitHub Issue / PR 工作台面板 Props。 */
export interface GitHubTabProps {
  readonly workspaceId: string;
  readonly worktreeId?: string;
  readonly onSendToComposer?: (snippet: string) => void;
}

/**
 * 基于本机 `gh` CLI 的 GitHub Issue / PR 工作台面板。
 *
 * 安全红线：所有写操作（评论 / Review）仅在草稿区编辑，必须经过两步人工确认
 * （点击「预览确认」→「确认提交到 GitHub」）才携带 `confirmedByUser: true` 触发写入。
 */
export function GitHubTab({ workspaceId, worktreeId, onSendToComposer }: GitHubTabProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [mode, setMode] = useState<'issues' | 'prs'>('issues');
  const [issues, setIssues] = useState<IssueItem[]>([]);
  const [prs, setPrs] = useState<PrItem[]>([]);
  const [selectedPrDiff, setSelectedPrDiff] = useState<{
    number: number;
    diff: string;
    truncated: boolean;
  } | null>(null);
  const [draftTarget, setDraftTarget] = useState<{ kind: 'issue' | 'pr'; number: number } | null>(
    null,
  );
  const [draftBody, setDraftBody] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const requestSeqRef = useRef(0);

  // 切换工作区或 Worktree 时立即清空草稿与列表状态，杜绝跨仓库误提交评论。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 工作区/Worktree 切换必须强制重置草稿态
  useEffect(() => {
    setDraftTarget(null);
    setDraftBody('');
    setConfirming(false);
    setSelectedPrDiff(null);
    setIssues([]);
    setPrs([]);
    setFeedback(null);
  }, [workspaceId, worktreeId]);

  const loadData = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setFeedback(null);
    try {
      const p = await window.kapibala.v0115.githubProbe({ workspaceId, worktreeId });
      if (seq !== requestSeqRef.current) return;
      setProbe(p);
      if (!p.installed || !p.authenticated || p.hasGitHubRemote === false) return;
      if (mode === 'issues') {
        const res = await window.kapibala.v0115.githubIssues({
          workspaceId,
          worktreeId,
          limit: 30,
        });
        if (seq !== requestSeqRef.current) return;
        setIssues(res.items);
      } else {
        const res = await window.kapibala.v0115.githubPrs({ workspaceId, worktreeId, limit: 30 });
        if (seq !== requestSeqRef.current) return;
        setPrs(res.items);
      }
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [workspaceId, worktreeId, mode]);

  useEffect(() => {
    void loadData();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [loadData]);

  const handleLoadPrDiff = async (prNumber: number) => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    try {
      const res = await window.kapibala.v0115.githubPrDiff({ workspaceId, worktreeId, prNumber });
      if (seq !== requestSeqRef.current) return;
      setSelectedPrDiff({ number: prNumber, diff: res.diff, truncated: res.truncated });
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  };

  const handleSubmitConfirmed = async () => {
    if (!draftTarget || !draftBody.trim()) return;
    const seq = requestSeqRef.current;
    setLoading(true);
    try {
      const payload =
        draftTarget.kind === 'issue'
          ? {
              workspaceId,
              worktreeId,
              action: 'comment_issue' as const,
              number: draftTarget.number,
              body: draftBody.trim(),
              confirmedByUser: true,
            }
          : {
              workspaceId,
              worktreeId,
              action: 'review_pr' as const,
              number: draftTarget.number,
              event: 'comment' as const,
              body: draftBody.trim(),
              confirmedByUser: true,
            };
      const res = await window.kapibala.v0115.githubWrite(payload);
      if (seq !== requestSeqRef.current) return;
      setFeedback(
        isEn
          ? `Submitted to GitHub (#${draftTarget.number}): ${res.output || 'ok'}`
          : `已提交至 GitHub (#${draftTarget.number})：${res.output || '成功'}`,
      );
      setDraftTarget(null);
      setDraftBody('');
      setConfirming(false);
    } catch (err) {
      if (seq === requestSeqRef.current) {
        setFeedback(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  };

  if (probe && (!probe.installed || !probe.authenticated || probe.hasGitHubRemote === false)) {
    return (
      <div className="kpbl-settings-stack" data-testid="workbench-github-unready">
        <p className="kpbl-settings-hint">
          {probe.hasGitHubRemote === false
            ? isEn
              ? 'Current workspace does not have a GitHub remote configured.'
              : '当前工作区未配置 GitHub 远程仓库（GitHub remote），无需拉取 Issue/PR。'
            : (probe.message ??
              (isEn
                ? 'GitHub CLI (gh) is not installed or not authenticated. Run `gh auth login` in terminal.'
                : '未检测到已登录的本机 gh CLI，请先安装并在终端执行 `gh auth login`。'))}
        </p>
        <Button size="sm" variant="outline" onClick={() => void loadData()}>
          {isEn ? 'Re-check gh CLI' : '重新检测 gh CLI'}
        </Button>
      </div>
    );
  }

  return (
    <div className="kpbl-settings-stack" data-testid="workbench-github-panel">
      <div className="kpbl-wb-toolbar">
        <Button
          size="sm"
          variant={mode === 'issues' ? 'solid' : 'ghost'}
          onClick={() => setMode('issues')}
        >
          Issues ({issues.length})
        </Button>
        <Button
          size="sm"
          variant={mode === 'prs' ? 'solid' : 'ghost'}
          onClick={() => setMode('prs')}
        >
          Pull Requests ({prs.length})
        </Button>
        <Button size="sm" variant="ghost" disabled={loading} onClick={() => void loadData()}>
          {loading ? '…' : isEn ? 'Refresh' : '刷新'}
        </Button>
      </div>

      {feedback ? <p className="kpbl-settings-hint">{feedback}</p> : null}

      {mode === 'issues' ? (
        <div className="kpbl-gh-list">
          {issues.map((item) => (
            <div key={item.number} className="kpbl-gh-row">
              <div>
                <strong>
                  #{item.number} {item.title}
                </strong>{' '}
                <Badge tone="neutral">{item.state}</Badge>
              </div>
              <div className="kpbl-gh-actions">
                {onSendToComposer ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      onSendToComposer(
                        `<github-issue number="${item.number}" title="${item.title}">\n请协助分析并处理 GitHub Issue #${item.number}：${item.title}\n</github-issue>`,
                      )
                    }
                  >
                    {isEn ? 'Insert to Chat' : '插入输入框'}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setDraftTarget({ kind: 'issue', number: item.number });
                    setConfirming(false);
                  }}
                >
                  {isEn ? 'Draft Comment' : '起草评论'}
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="kpbl-gh-list">
          {prs.map((pr) => (
            <div key={pr.number} className="kpbl-gh-row">
              <div>
                <strong>
                  #{pr.number} {pr.title}
                </strong>{' '}
                <Badge tone="neutral">{pr.state}</Badge>
              </div>
              <div className="kpbl-gh-actions">
                <Button size="sm" variant="ghost" onClick={() => void handleLoadPrDiff(pr.number)}>
                  Diff
                </Button>
                {onSendToComposer ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      onSendToComposer(
                        `<github-pr number="${pr.number}" title="${pr.title}">\n请评审 GitHub PR #${pr.number}（${pr.headRefName ?? ''} → ${pr.baseRefName ?? ''}）：${pr.title}\n</github-pr>`,
                      )
                    }
                  >
                    {isEn ? 'Insert to Chat' : '插入输入框'}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setDraftTarget({ kind: 'pr', number: pr.number });
                    setConfirming(false);
                  }}
                >
                  {isEn ? 'Draft Review' : '起草评审'}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {selectedPrDiff ? (
        <section className="kpbl-settings-section">
          <strong>
            PR #{selectedPrDiff.number} Diff {selectedPrDiff.truncated ? '(16 KiB truncated)' : ''}
          </strong>
          <pre className="kpbl-gh-diff">{selectedPrDiff.diff}</pre>
        </section>
      ) : null}

      {draftTarget ? (
        <section className="kpbl-settings-section" data-testid="github-write-draft">
          <strong>
            {isEn
              ? `Draft ${draftTarget.kind === 'issue' ? 'Issue Comment' : 'PR Review'} #${draftTarget.number}`
              : `草稿：${draftTarget.kind === 'issue' ? 'Issue 评论' : 'PR 评审'} #${draftTarget.number}`}
          </strong>
          <textarea
            className="kpbl-textarea"
            rows={3}
            value={draftBody}
            onChange={(e) => {
              setDraftBody(e.target.value);
              if (confirming) setConfirming(false);
            }}
            placeholder={
              isEn ? 'Write your comment draft…' : '输入评论草稿（必须人工二次确认才会提交）…'
            }
          />
          <div className="kpbl-settings-actions">
            {!confirming ? (
              <Button
                size="sm"
                variant="solid"
                disabled={!draftBody.trim()}
                onClick={() => setConfirming(true)}
              >
                {isEn ? 'Review & Confirm' : '预览并确认'}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="danger"
                disabled={loading}
                onClick={() => void handleSubmitConfirmed()}
              >
                {isEn ? 'Confirm Submit to GitHub' : '确认提交到 GitHub'}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setDraftTarget(null);
                setConfirming(false);
              }}
            >
              {isEn ? 'Cancel' : '取消'}
            </Button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
