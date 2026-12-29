import { useCallback, useEffect, useRef, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import type { SwarmAction } from '../../../shared/swarm-contracts.js';
import { subscribeSwarmChange } from '../../app/SwarmDelivery.js';
import { useI18n } from '../../i18n.js';
import { Badge, Button, EmptyState, Icon } from '../../ui/index.js';
import { SwarmBudget } from './SwarmBudget.js';
import { Evidence } from './SwarmEvidence.js';
import { SwarmHistory } from './SwarmHistory.js';
import { SwarmMembers } from './SwarmMembers.js';
import { SwarmMessages } from './SwarmMessages.js';
import { SwarmPlanForm } from './SwarmPlanForm.js';
import { swarmErrorMessage, swarmLabel } from './swarm-labels.js';

type Snapshot = Output<'run.swarm'>;

/** 仅原生会话提供按分支绑定的请求函数。切换分支或会话时由父级重新挂载。 */
export interface SwarmTabProps {
  readonly scopeKey?: string;
  readonly approval?: boolean;
  readonly onMember?: (sessionId: string) => void;
  readonly request?: (action: SwarmAction) => Promise<Snapshot>;
}

/** 只在面板挂载且可见时读取快照。操作开始后丢弃旧查询，避免暂停结果被先前的运行中快照覆盖。 */
export function SwarmTab({ request, onMember, approval }: SwarmTabProps) {
  const en = useI18n().locale === 'en';
  const l = (zh: string, english: string) => (en ? english : zh);
  const label = (key: string) => swarmLabel(key, en);
  const latest = useRef(request);
  latest.current = request;
  const sequence = useRef(0);
  const reading = useRef(false);
  const acting = useRef(false);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [page, setPage] = useState('members');
  const [history, setHistory] = useState(false);
  const [branches, setBranches] = useState('');
  const [draft, setDraft] = useState(false);
  const [confirm, setConfirm] = useState('');
  const [patch, setPatch] = useState<{ id: string } & NonNullable<Snapshot['diff']>>();
  const readError = useRef(false);
  const run = snapshot?.run;
  const previous = useRef<string | undefined>(undefined);

  const send = useCallback(
    async (action: SwarmAction): Promise<boolean> => {
      const call = latest.current;
      const read = action.kind === 'get';
      if (!call || acting.current || (read && reading.current)) return false;
      const ticket = ++sequence.current;
      if (read) reading.current = true;
      else {
        acting.current = true;
        setBusy(true);
        setConfirm('');
      }
      try {
        const result = await call(action);
        if (ticket !== sequence.current) return false;
        setSnapshot(result);
        if (!read || readError.current) {
          readError.current = false;
          setErrorText('');
        }
        if (action.kind === 'plan' || action.kind === 'auto') {
          setDraft(false);
          setPage('members');
        }
        if (result.diff && result.run) setPatch({ id: result.run.id, ...result.diff });
        return true;
      } catch (caught) {
        if (ticket === sequence.current) {
          readError.current = read;
          setErrorText(swarmErrorMessage(caught, en));
          setPatch(undefined);
        }
        return false;
      } finally {
        if (read) reading.current = false;
        else {
          acting.current = false;
          if (ticket === sequence.current) setBusy(false);
        }
      }
    },
    [en],
  );

  const pollMs =
    run && (run.status === 'running' || run.status === 'pausing' || run.check?.status === 'running')
      ? 2500
      : run && (run.status === 'preview' || run.status === 'paused' || run.status === 'needs_user')
        ? 8000
        : 0;

  useEffect(() => {
    if (!latest.current) return;
    const read = () => {
      if (!document.hidden) void send({ kind: 'get' });
    };
    read();
    const off = subscribeSwarmChange(read);
    document.addEventListener('visibilitychange', read);
    return () => {
      sequence.current++;
      reading.current = false;
      off();
      document.removeEventListener('visibilitychange', read);
    };
  }, [send]);

  useEffect(() => {
    if (!latest.current || !pollMs) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void send({ kind: 'get' });
    }, pollMs);
    return () => window.clearInterval(timer);
  }, [pollMs, send]);

  useEffect(() => {
    if (previous.current === run?.id) return;
    previous.current = run?.id;
    setBranches('');
    setConfirm('');
    setPage('members');
    setDraft(false);
    setPatch(undefined);
  }, [run?.id]);

  if (!request) {
    return (
      <section className="kpbl-context-tab kpbl-swarm" aria-label={l('蜂群协作', 'Agent Swarm')}>
        <EmptyState
          icon="git-branch"
          title={l('蜂群协作', 'Agent Swarm')}
          description={l('请选择已打开的原生会话。', 'Open a native session to use Swarm.')}
        />
      </section>
    );
  }

  const ended = run?.status === 'ready_for_review' || run?.status === 'cancelled';
  const preview = run?.status === 'preview';
  const failures = run?.tasks.some((t) => t.phase === 'failed');
  const done = run?.tasks.filter((t) => t.phase === 'submitted').length ?? 0;
  const action = (kind: 'start' | 'pause' | 'resume' | 'stop' | 'sync' | 'diff') => {
    if (run) void send({ kind, id: run.id });
  };

  return (
    <section className="kpbl-context-tab kpbl-swarm" aria-label={l('蜂群协作', 'Agent Swarm')}>
      <header className="kpbl-context-toolbar">
        <div className="kpbl-swarm-toolbar-title">
          <Icon name="git-branch" size={15} />
          <h2 className="kpbl-context-toolbar-title truncate">{l('蜂群协作', 'Agent Swarm')}</h2>
        </div>
        <div className="kpbl-swarm-toolbar-actions">
          {!history && ended && (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => setDraft(!draft)}>
              {draft ? l('返回', 'Back') : l('新计划', 'New plan')}
            </Button>
          )}
          <Button size="xs" variant="ghost" onClick={() => setHistory(!history)}>
            {history ? l('当前运行', 'Current run') : l('历史', 'History')}
          </Button>
          {!history && (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => void send({ kind: 'get' })}
            >
              {l('刷新', 'Refresh')}
            </Button>
          )}
        </div>
      </header>

      <div className="kpbl-context-scroll">
        {errorText && (
          <div role="alert" className="kpbl-context-banner" data-tone="danger">
            <Icon name="warning-circle" size={14} />
            <span>{errorText}</span>
          </div>
        )}

        {approval && (
          <div className="kpbl-context-banner" data-tone="info">
            <Button
              size="xs"
              variant="solid"
              onClick={() => {
                const deck = document.querySelector<HTMLElement>('.kpbl-approval-deck');
                if (!deck) return;
                deck.scrollIntoView({ block: 'nearest' });
                deck.tabIndex = -1;
                deck.focus();
              }}
            >
              {l('查看待审批请求', 'View pending approval')}
            </Button>
          </div>
        )}

        {history ? (
          <SwarmHistory request={request} en={en} expected={run?.id} label={label} />
        ) : (
          <>
            {!snapshot && !errorText && (
              <span className="kpbl-swarm-hint">{l('读取中…', 'Loading…')}</span>
            )}
            {(snapshot?.run === null || draft) && (
              <SwarmPlanForm
                busy={busy}
                en={en}
                expected={run?.id ?? null}
                send={send}
                label={label}
              />
            )}
            {run && !draft && (
              <>
                <section className="kpbl-context-card">
                  <div className="kpbl-context-card-header">
                    <Badge icon="git-branch">{label(run.template)}</Badge>
                    <Badge
                      tone={
                        run.status === 'needs_user'
                          ? 'warning'
                          : run.status === 'ready_for_review'
                            ? 'success'
                            : run.status === 'running'
                              ? 'pulse'
                              : 'neutral'
                      }
                    >
                      {label(run.status)}
                    </Badge>
                  </div>

                  <h3 className="kpbl-context-card-title">{run.goal}</h3>
                  <div className="kpbl-swarm-progress" aria-hidden="true">
                    {run.tasks.map((t) => (
                      <span key={t.id} data-phase={t.phase} />
                    ))}
                  </div>
                  <div className="kpbl-swarm-stats">
                    <div className="kpbl-swarm-stat">
                      <span>{l('已交付', 'Submitted')}</span>
                      <strong>
                        {done}/{run.tasks.length}
                      </strong>
                    </div>
                    <div className="kpbl-swarm-stat">
                      <span>{l('并发', 'Parallel')}</span>
                      <strong>{run.parallel}</strong>
                    </div>
                    <div className="kpbl-swarm-stat">
                      <span>Tokens</span>
                      <strong>{run.tokens.toLocaleString()}</strong>
                    </div>
                  </div>
                  <SwarmBudget key={run.id} run={run} en={en} send={send} busy={busy} />
                  {run.cardId && (
                    <span className="kpbl-swarm-meta">
                      {l('根卡', 'Card')} {run.cardId}
                    </span>
                  )}
                  {!preview && run.reason && (
                    <div
                      className="kpbl-context-banner"
                      data-tone={run.status === 'needs_user' ? 'danger' : 'info'}
                    >
                      <span>{label(run.reason)}</span>
                    </div>
                  )}

                  {preview && (
                    <span className="kpbl-swarm-hint">
                      {run.template === 'parallel'
                        ? l(
                            '每次派发与复核都会创建本地分支和工作树，并消耗模型额度。基线 ',
                            'Each attempt creates a branch and worktree and uses model credits. Base ',
                          ) + run.base
                        : l(
                            '启动将消耗模型额度，每项最多自动返工两次。',
                            'Starting uses model credits. Up to two revisions per worker.',
                          )}
                    </span>
                  )}

                  <div className="kpbl-swarm-row">
                    {preview && run.template === 'parallel' && (
                      <>
                        <Button
                          variant="solid"
                          size="sm"
                          disabled={busy}
                          onClick={() => {
                            if (branches === run.id) {
                              void send({
                                kind: 'startWritable',
                                id: run.id,
                                confirmBranches: true,
                              });
                            } else {
                              setConfirm('');
                              setBranches(run.id);
                            }
                          }}
                        >
                          {branches === run.id
                            ? l('确认创建分支并启动', 'Confirm branches and start')
                            : l('启动隔离开发', 'Start isolated work')}
                        </Button>
                        {branches === run.id && (
                          <Button size="sm" variant="ghost" onClick={() => setBranches('')}>
                            {l('返回', 'Back')}
                          </Button>
                        )}
                      </>
                    )}
                    {preview && run.template !== 'parallel' && (
                      <Button
                        variant="solid"
                        size="sm"
                        disabled={busy}
                        onClick={() => action('start')}
                      >
                        {l('确认启动', 'Start swarm')}
                      </Button>
                    )}
                    {run.status === 'running' && (
                      <Button size="sm" disabled={busy} onClick={() => action('pause')}>
                        {l('暂停', 'Pause')}
                      </Button>
                    )}
                    {(run.status === 'paused' || run.status === 'needs_user') && !failures && (
                      <Button
                        size="sm"
                        variant="solid"
                        disabled={busy || run.syncPending}
                        onClick={() => action('resume')}
                      >
                        {l('继续', 'Resume')}
                      </Button>
                    )}
                    {run.syncPending && (
                      <Button size="sm" disabled={busy} onClick={() => action('sync')}>
                        {l('同步根卡', 'Sync card')}
                      </Button>
                    )}
                    {!ended && (
                      <Button
                        size="sm"
                        disabled={busy || run.syncPending}
                        variant={confirm === run.id ? 'danger' : 'outline'}
                        onClick={() => {
                          if (confirm === run.id) {
                            action('stop');
                          } else {
                            setBranches('');
                            setConfirm(run.id);
                          }
                        }}
                      >
                        {confirm === run.id
                          ? l('确认停止', 'Confirm stop')
                          : preview
                            ? l('取消计划', 'Cancel plan')
                            : l('停止', 'Stop')}
                      </Button>
                    )}
                    {confirm === run.id && (
                      <Button size="sm" variant="ghost" onClick={() => setConfirm('')}>
                        {l('返回', 'Back')}
                      </Button>
                    )}
                  </div>
                </section>

                <div className="kpbl-swarm-subtabs">
                  {(['members', 'messages', 'evidence'] as const).map((p) => (
                    <Button
                      size="xs"
                      key={p}
                      variant={page === p ? 'solid' : 'ghost'}
                      aria-pressed={page === p}
                      onClick={() => setPage(p)}
                    >
                      {label(p)}
                      {p === 'messages' ? ` · ${run.totalPosts}` : ''}
                    </Button>
                  ))}
                </div>

                {page === 'members' && (
                  <SwarmMembers
                    key={run.id}
                    run={run}
                    label={label}
                    en={en}
                    busy={busy}
                    send={send}
                    onMember={onMember}
                  />
                )}

                {page === 'messages' && (
                  <SwarmMessages
                    key={run.id}
                    run={run}
                    en={en}
                    label={label}
                    busy={busy}
                    send={send}
                  />
                )}

                {page === 'evidence' && (
                  <Evidence
                    run={run}
                    en={en}
                    label={label}
                    busy={busy}
                    load={() => action('diff')}
                    send={send}
                    key={run.id}
                    patch={
                      patch?.id === run.id && patch.digest === run.previewDigest ? patch : undefined
                    }
                  />
                )}
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}
