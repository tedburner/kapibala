import { useCallback, useEffect, useRef, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { Badge, Button, EmptyState, Icon } from '../../ui/index.js';
import type { SwarmTabProps } from './SwarmTab.js';

/** 历史只读回顾，不重放运行。撤销绑定原摘要和当前分支，冲突保留现场。 */
export function SwarmHistory({
  request,
  expected,
  label,
  en,
}: {
  request: NonNullable<SwarmTabProps['request']>;
  expected?: string;
  label: (s: string) => string;
  en: boolean;
}) {
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<Output<'run.swarm'>['history']>();
  const [error, setError] = useState(false);
  const [pending, setPending] = useState(false);
  const [confirm, setConfirm] = useState('');
  const latest = useRef(request);
  latest.current = request;
  const ticket = useRef(0);
  const mounted = useRef(true);
  const l = (zh: string, english: string) => (en ? english : zh);

  const load = useCallback(async (nextOffset: number) => {
    const seq = ++ticket.current;
    setItems(undefined);
    setConfirm('');
    setError(false);
    try {
      const result = await latest.current({ kind: 'history', offset: nextOffset });
      if (mounted.current && seq === ticket.current) setItems(result.history);
    } catch {
      if (mounted.current && seq === ticket.current) setError(true);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load(offset);
    return () => {
      mounted.current = false;
      ticket.current++;
    };
  }, [load, offset]);

  async function restore(id: string, digest: string) {
    if (!expected || pending) return;
    if (confirm !== id) {
      setConfirm(id);
      return;
    }
    setConfirm('');
    setPending(true);
    try {
      await latest.current({ kind: 'restore', id, digest, expected, confirmed: true });
      if (mounted.current) await load(offset);
    } catch {
      if (mounted.current) setError(true);
    } finally {
      if (mounted.current) setPending(false);
    }
  }

  return (
    <>
      <div className="kpbl-swarm-row">
        <Button size="xs" disabled={pending || !offset} onClick={() => setOffset(offset - 20)}>
          {l('上一页', 'Previous')}
        </Button>
        <Button
          size="xs"
          disabled={pending || items?.length !== 20}
          onClick={() => setOffset(offset + 20)}
        >
          {l('下一页', 'Next')}
        </Button>
        <Button size="xs" variant="ghost" disabled={pending} onClick={() => void load(offset)}>
          {l('重新加载', 'Reload')}
        </Button>
      </div>

      {error && (
        <div role="alert" className="kpbl-context-banner" data-tone="danger">
          <Icon name="warning-circle" size={14} />
          <span>
            {l(
              '操作未完成，请核对当前运行和目标文件状态。',
              'Check the current run and file state.',
            )}
          </span>
        </div>
      )}

      {items === undefined && !error && (
        <span className="kpbl-swarm-hint">{l('读取中…', 'Loading…')}</span>
      )}

      {items?.length === 0 && (
        <EmptyState
          icon="git-branch"
          title={l('没有更多历史记录', 'No more history')}
          description={l(
            '已完成的蜂群计划与检查点会归档在此。',
            'Completed swarm runs appear here.',
          )}
        />
      )}

      {items?.map((r) => (
        <article key={r.id} className="kpbl-context-card">
          <div className="kpbl-context-card-header">
            <strong className="truncate">{r.goal}</strong>
            <Badge
              tone={
                r.status === 'ready_for_review'
                  ? 'success'
                  : r.status === 'needs_user'
                    ? 'warning'
                    : 'neutral'
              }
            >
              {label(r.status)}
            </Badge>
          </div>
          <span className="kpbl-swarm-digest" title={r.id}>
            {r.id}
          </span>
          {r.summary && <div className="kpbl-swarm-body">{r.summary}</div>}
          {r.checkpoint && (
            <span className="kpbl-swarm-meta">
              {label(r.application ?? '')} · {r.checkpoint}
            </span>
          )}
          {r.digest && r.application !== 'reverted' && (
            <>
              <span className="kpbl-swarm-digest" title={r.digest}>
                {r.digest}
              </span>
              <div className="kpbl-swarm-row">
                <Button
                  size="xs"
                  variant="danger"
                  disabled={pending || !expected}
                  onClick={() => void restore(r.id, r.digest!)}
                >
                  {confirm === r.id
                    ? l('确认恢复检查点原文件', 'Confirm restore')
                    : l('撤销历史应用', 'Undo past application')}
                </Button>
                {confirm === r.id && (
                  <Button size="xs" variant="ghost" onClick={() => setConfirm('')}>
                    {l('取消', 'Cancel')}
                  </Button>
                )}
              </div>
            </>
          )}
        </article>
      ))}
    </>
  );
}
