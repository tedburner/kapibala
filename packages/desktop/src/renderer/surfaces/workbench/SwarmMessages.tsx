import { useState } from 'react';
import type { SwarmAction, SwarmView } from '../../../shared/swarm-contracts.js';
import { Badge, Button, Select, TextArea } from '../../ui/index.js';

/** 团队共享消息只展示宿主投影的最近 32 条，发送时按当前未交付成员过滤定向收件人。 */
export function SwarmMessages({
  run,
  en,
  label,
  busy,
  send,
}: {
  run: SwarmView;
  en: boolean;
  label: (key: string) => string;
  busy: boolean;
  send: (action: SwarmAction) => Promise<boolean>;
}) {
  const l = (zh: string, english: string) => (en ? english : zh);
  const preview = run.status === 'preview';
  const ended = run.status === 'ready_for_review' || run.status === 'cancelled';
  const [mail, setMail] = useState({ to: 'all', text: '' });
  const target =
    mail.to === 'all' || run.tasks.some((t) => t.member === mail.to && t.phase !== 'submitted')
      ? mail.to
      : 'all';

  return (
    <>
      {!preview && !ended && (
        <section className="kpbl-context-card">
          <Select
            aria-label={l('收件人', 'Recipient')}
            value={target}
            onValueChange={(to) => setMail((prev) => ({ ...prev, to }))}
            options={[
              { label: l('全体公告', 'Broadcast'), value: 'all' },
              ...run.tasks
                .filter((t) => t.phase !== 'submitted')
                .map((t) => ({ label: `@${t.member}`, value: t.member })),
            ]}
          />
          <TextArea
            rows={2}
            label={l('补充信息', 'Note')}
            value={mail.text}
            onValueChange={(text) => setMail({ to: target, text })}
            maxLength={2000}
            disabled={busy}
          />
          <div className="kpbl-swarm-row">
            <Button
              size="sm"
              variant="solid"
              disabled={!mail.text.trim() || busy || run.syncPending}
              onClick={async () => {
                if (await send({ kind: 'post', id: run.id, member: target, text: mail.text })) {
                  setMail({ to: 'all', text: '' });
                }
              }}
            >
              {l('发送', 'Send')}
            </Button>
          </div>
        </section>
      )}

      {run.totalPosts > run.posts.length && (
        <span className="kpbl-swarm-hint">
          {l(
            '仅显示最近 32 条，完整记录见 /swarm board',
            'Latest 32 only. See /swarm board for history.',
          )}
        </span>
      )}

      {run.posts.length === 0 ? (
        <span className="kpbl-swarm-hint">{l('暂无团队消息。', 'No team messages yet.')}</span>
      ) : (
        run.posts
          .slice()
          .reverse()
          .map((p) => (
            <article className="kpbl-context-card" key={p.seq}>
              <div className="kpbl-context-card-header">
                <Badge>{label(p.kind)}</Badge>
                <span className="kpbl-swarm-meta">
                  #{p.seq} · {p.from} → {p.to}
                </span>
              </div>
              <div className="kpbl-swarm-body">
                {p.text}
                {p.clipped ? '…' : ''}
              </div>
            </article>
          ))
      )}
    </>
  );
}
