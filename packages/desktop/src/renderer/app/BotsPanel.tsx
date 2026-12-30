import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopAPI, Output, Params } from '../../shared/contracts.js';
import { Badge, Button } from '../ui/index.js';
import { Editor } from './BotEditor.js';
import { BotSettingsExtras } from './BotSettingsExtras.js';

type Action = Params<'bots.workbench'>['action'];
type View = Output<'bots.workbench'>;
type Detail = NonNullable<View['detail']>;
type Send = (action: Action) => Promise<boolean>;
const button = 'kpbl-btn';
const field =
  'w-full rounded-[calc(var(--kpbl-r-sm)+2px)] border border-[var(--kpbl-line-default)] bg-[var(--kpbl-bg-canvas)] px-2.5 py-1.5 text-sm text-[var(--kpbl-ink-strong)] focus:border-[var(--kpbl-line-strong)] focus:bg-[var(--kpbl-bg-surface)] focus:outline-none';
const row =
  'space-y-2 rounded-[calc(var(--kpbl-r-md)+2px)] border border-[var(--kpbl-line-subtle)] bg-[var(--kpbl-bg-surface)] p-4 text-sm break-words shadow-[var(--kpbl-shadow-card)]';
const labels = { active: '已启用', paused: '已暂停', archived: '已归档' };
const tabs = ['对话', '收件箱', '任务', '定时巡检', '设置'] as const;
const op = () => crypto.randomUUID();

/** 只读刷新不覆盖正在编辑的表单，工作区变化时由父组件卸载并清空私有内容。 */
export function BotsPanel({ api, workspaceId }: { api: DesktopAPI; workspaceId: string }) {
  const [view, setView] = useState<View>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [creating, create] = useState(false);
  const [answer, setAnswer] = useState<View['result']>();
  const sequence = useRef(0);
  const selected = useRef<string | undefined>(undefined);
  const send = useCallback<Send>(
    async (action) => {
      const token = ++sequence.current;
      setError('');
      setBusy(true);
      try {
        if (!api.bots) throw Error('UNAVAILABLE');
        const next = await api.bots({ workspaceId, action });
        if (token !== sequence.current) return false;
        if (next.detail?.botId !== selected.current) setAnswer(undefined);
        selected.current = next.detail?.botId;
        if (next.result) setAnswer(next.result);
        setView(next);
        if (action.type === 'create' || action.type === 'read') create(false);
        return true;
      } catch {
        if (token === sequence.current) {
          if (action.type === 'read') {
            setView(undefined);
            setAnswer(undefined);
          }
          setError('操作未完成。请核对项目信任、配置修订和任务状态后刷新。');
        }
        return false;
      } finally {
        if (token === sequence.current) setBusy(false);
      }
    },
    [api, workspaceId],
  );
  useEffect(() => {
    void send({ type: 'read' });
    return () => {
      sequence.current++;
    };
  }, [send]);
  return (
    <div className="grid min-h-0 gap-4 text-sm text-[var(--text-primary)] sm:grid-cols-[13rem_minmax(0,1fr)]">
      <aside className="space-y-2">
        <div className="flex gap-2">
          <Button size="sm" variant="solid" disabled={busy} onClick={() => create(true)}>
            新建助手
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void send({ type: 'read', botId: selected.current })}
          >
            刷新
          </Button>
        </div>
        {view?.bots.map((b) => (
          <button
            type="button"
            key={b.botId}
            disabled={busy}
            aria-pressed={!creating && view.detail?.botId === b.botId}
            className="kpbl-vendor-item"
            onClick={() => void send({ type: 'read', botId: b.botId })}
          >
            <span className="min-w-0 flex-1 truncate">{b.name}</span>
            <Badge tone={b.status === 'active' ? 'success' : 'neutral'}>{labels[b.status]}</Badge>
          </button>
        ))}
      </aside>
      <section className="min-w-0 space-y-3">
        {busy && <output>正在处理…</output>}
        {error && <p role="alert">{error}</p>}
        {view &&
          (creating || !view.bots.length ? (
            <Editor templates={view.templates} send={send} busy={busy} />
          ) : view.detail ? (
            <BotDetail
              key={view.detail.botId}
              detail={view.detail}
              answer={answer}
              exportedJson={view.exportedJson}
              boards={view.boards}
              busy={busy}
              send={send}
            />
          ) : (
            <p>选择一个助手查看对话和待审事项，或从模板新建。</p>
          ))}
      </section>
    </div>
  );
}
function BotDetail({
  detail: d,
  boards,
  answer,
  exportedJson,
  busy,
  send,
}: {
  detail: Detail;
  boards: View['boards'];
  answer: View['result'];
  exportedJson?: string;
  busy: boolean;
  send: Send;
}) {
  const [tab, select] = useState<(typeof tabs)[number]>('对话');
  const [role, setRole] = useState<'home' | 'patrol' | 'task'>('home');
  const [prompt, setPrompt] = useState('');
  const [board, setBoard] = useState('');
  const [archive, confirm] = useState(false);
  const [expression, setExpression] = useState('0 9 * * 1-5');
  const [inspection, setInspection] = useState('');
  const { botId, status } = d;
  const active = status === 'active';
  const owned = () => ({ botId, operationId: op() });
  const change = (next: Detail['status']) =>
    void send({ type: 'status', ...owned(), revision: d.profileRevision, status: next });
  const target = board || boards[0]?.id;
  const pending = d.inbox.length + d.proposals.filter((x) => x.status === 'pending').length;
  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-[calc(var(--kpbl-r-md)+2px)] border border-[var(--kpbl-line-subtle)] bg-[var(--kpbl-bg-surface)] px-4 py-3 shadow-[var(--kpbl-shadow-card)]">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="break-all text-[var(--kpbl-text-base)] text-[var(--kpbl-ink-strong)]">
            {d.name}
          </strong>
          <Badge tone={active ? 'success' : 'neutral'}>
            {labels[status]} · {d.maxMode}
          </Badge>
        </div>
        {status !== 'archived' && (
          <Button
            size="sm"
            variant={active ? 'outline' : 'solid'}
            disabled={busy}
            onClick={() => change(active ? 'paused' : 'active')}
          >
            {active ? '暂停' : '启用'}
          </Button>
        )}
      </header>
      <nav className="flex flex-wrap gap-1.5" aria-label="助手工作台">
        {tabs.map((t) => (
          <Button
            key={t}
            size="sm"
            variant={tab === t ? 'solid' : 'outline'}
            aria-pressed={tab === t}
            onClick={() => select(t)}
          >
            {t}
            {t === '收件箱' && pending > 0 ? ` · ${pending}` : ''}
          </Button>
        ))}
      </nav>
      {tab === '对话' && (
        <>
          <p className="whitespace-pre-wrap break-words">{d.soul}</p>
          <select
            aria-label="会话类型"
            className={field}
            value={role}
            onChange={(e) => setRole(e.target.value as typeof role)}
          >
            <option value="home">主会话 · 仅交流</option>
            <option value="task">独立任务 · 当前项目</option>
            <option value="patrol">只读巡检 · 当前项目</option>
          </select>
          <textarea
            aria-label="发送给助手"
            className={field}
            rows={4}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={active ? '输入问题或任务…' : '启用助手后可以发送'}
            disabled={!active}
          />
          <button
            type="button"
            className={button}
            disabled={busy || !active || !prompt.trim()}
            onClick={async () => {
              if (await send({ type: 'trigger', role, prompt, ...owned() })) setPrompt('');
            }}
          >
            发送
          </button>
        </>
      )}
      {answer && (
        <output className="block whitespace-pre-wrap break-words">
          {answer.errorCode || answer.text || answer.status}
        </output>
      )}
      {tab === '收件箱' && (
        <>
          {!d.inbox.length && !d.proposals.length && <p>暂无巡检建议或记忆提议。</p>}
          {d.inbox.length > 0 &&
            (boards.length ? (
              <select
                className={field}
                aria-label="目标看板"
                value={target}
                onChange={(e) => setBoard(e.target.value)}
              >
                {boards.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            ) : (
              <p>请先在项目看板中创建看板。</p>
            ))}
          {d.inbox.map((i) => (
            <div key={i.itemId} className={row}>
              <strong>
                {i.title} · 观察 {i.count} 次
              </strong>
              <p>{i.summary}</p>
              {(['draft', 'draftAndStart'] as const).map((type) => (
                <button
                  key={type}
                  type="button"
                  className={button}
                  disabled={busy || !target || !active}
                  onClick={() =>
                    target &&
                    void send({
                      type,
                      ...owned(),
                      boardId: target,
                      itemId: i.itemId,
                      digest: i.digest,
                    })
                  }
                >
                  {type === 'draft' ? '仅建草稿卡' : '建卡并启动'}
                </button>
              ))}
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() =>
                  void send({ type: 'dismiss', ...owned(), itemId: i.itemId, digest: i.digest })
                }
              >
                忽略
              </button>
            </div>
          ))}
          {d.proposals.map((i) => (
            <div key={i.proposalId} className={row}>
              <strong>项目记忆 · {i.status === 'applied' ? '已采纳' : '待审核'}</strong>
              <p>{i.rationale}</p>
              <pre className="whitespace-pre-wrap break-words">{i.proposedMarkdown}</pre>
              {(i.status === 'applied'
                ? (['revert'] as const)
                : (['apply', 'reject'] as const)
              ).map((decision) => (
                <button
                  type="button"
                  key={decision}
                  className={button}
                  disabled={busy}
                  onClick={() =>
                    void send({ type: 'proposal', ...owned(), proposalId: i.proposalId, decision })
                  }
                >
                  {{ apply: '采纳', reject: '拒绝', revert: '撤销' }[decision]}
                </button>
              ))}
            </div>
          ))}
        </>
      )}
      {tab === '任务' && (
        <>
          {d.running.map((x) => (
            <div key={x.triggerId} className={row}>
              {x.status}{' '}
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() => void send({ type: 'cancel', ...owned(), triggerId: x.triggerId })}
              >
                取消任务
              </button>
            </div>
          ))}
          {d.cards.map((c) => (
            <div className={row} key={c.id}>
              {c.title} · {c.column}{' '}
              {c.column === 'todo' && (
                <button
                  type="button"
                  className={button}
                  disabled={busy || !active}
                  onClick={() =>
                    void send({ type: 'claim', ...owned(), cardId: c.id, updatedAt: c.updatedAt })
                  }
                >
                  启动任务
                </button>
              )}
            </div>
          ))}
          <strong>近期动态</strong>
          {!d.feed.length && <p>任务完成后，结果会显示在这里。</p>}
          {d.feed.map((x) => (
            <div key={x.runId} className={row}>
              {new Date(x.updatedAt).toLocaleString()} · {x.status}
              <p>{x.summary}</p>
            </div>
          ))}
        </>
      )}
      {tab === '定时巡检' && (
        <>
          <label className="block">
            Cron 表达式（本机时区）
            <input
              className={field}
              value={expression}
              onChange={(e) => setExpression(e.target.value)}
            />
          </label>
          <textarea
            className={field}
            aria-label="巡检任务"
            placeholder="检查项目并提交建议"
            value={inspection}
            onChange={(e) => setInspection(e.target.value)}
          />
          <button
            type="button"
            className={button}
            disabled={busy || !inspection.trim() || !active}
            onClick={async () => {
              if (
                await send({
                  type: 'schedule',
                  ...owned(),
                  expression,
                  prompt: inspection,
                  name: inspection.trim().slice(0, 32),
                })
              )
                setInspection('');
            }}
          >
            添加巡检
          </button>
          {d.schedules.map((t) => (
            <div key={t.id} className={row}>
              {t.name} · {t.expression}{' '}
              {t.enabled && t.nextRunAt ? new Date(t.nextRunAt).toLocaleString() : '已暂停'}
              <button
                type="button"
                className={button}
                disabled={busy || !t.enabled}
                onClick={() => void send({ type: 'testSchedule', ...owned(), taskId: t.id })}
              >
                试跑
              </button>
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() =>
                  void send({
                    type: 'removeSchedule',
                    ...owned(),
                    taskId: t.id,
                    revision: t.revision,
                  })
                }
              >
                移除
              </button>
            </div>
          ))}
        </>
      )}
      {tab === '设置' &&
        (status === 'archived' ? (
          <p>助手已归档，历史记录仍可查看。</p>
        ) : (
          <>
            <Editor key={d.profileRevision} detail={d} templates={[]} send={send} busy={busy} />
            <BotSettingsExtras detail={d} exportedJson={exportedJson} busy={busy} send={send} />
            {archive ? (
              <div className={`${row} flex flex-wrap items-center justify-between gap-2`}>
                <span>归档后不能重新启用，确认归档？</span>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy}
                    onClick={() => change('archived')}
                  >
                    确认归档
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => confirm(false)}>
                    取消
                  </Button>
                </div>
              </div>
            ) : (
              <Button size="sm" variant="danger" disabled={busy} onClick={() => confirm(true)}>
                归档助手
              </Button>
            )}
          </>
        ))}
    </>
  );
}
