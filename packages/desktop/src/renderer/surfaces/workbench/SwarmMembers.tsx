import { useState } from 'react';
import type { SwarmAction, SwarmView } from '../../../shared/swarm-contracts.js';
import { Badge, Button, TextArea } from '../../ui/index.js';

/** 只向已交付并释放写租约的成员提供会话跳转，依赖从当前计划按任务 ID 解析。 */
export function SwarmMembers({
  run,
  en,
  label,
  onMember,
  busy,
  send,
}: {
  run: SwarmView;
  en: boolean;
  label: (s: string) => string;
  onMember?: (id: string) => void;
  busy: boolean;
  send: (a: SwarmAction) => void;
}) {
  const l = (zh: string, english: string) => (en ? english : zh);
  const preview = run.status === 'preview';
  const [edit, setEdit] = useState<{ member: string; brief: string }>();

  return run.tasks.map((t) => {
    const canRetry =
      t.phase === 'failed' && run.status === 'needs_user' && run.reason !== 'REVIEW_LIMIT';
    const isEditing = preview && edit?.member === t.member;
    const hasMeta =
      Boolean(t.model) ||
      Boolean(t.agent) ||
      t.dependsOn.length > 0 ||
      Boolean(t.waitingFor) ||
      t.retries > 0;
    const hasActions = (preview && !isEditing) || Boolean(t.childSessionId && onMember) || canRetry;

    return (
      <article className="kpbl-context-card" key={t.member}>
        <div className="kpbl-context-card-header">
          <strong>@{t.member}</strong>
          <Badge
            tone={
              t.phase === 'submitted'
                ? 'success'
                : t.phase === 'failed'
                  ? 'danger'
                  : t.phase === 'active'
                    ? 'pulse'
                    : 'neutral'
            }
          >
            {preview ? l('待启动', 'Planned') : label(t.phase)}
          </Badge>
        </div>

        {isEditing ? (
          <>
            <TextArea
              label={l('成员任务', 'Member brief')}
              value={edit.brief}
              onValueChange={(brief) => setEdit({ ...edit, brief })}
              rows={3}
              maxLength={2000}
              disabled={busy}
            />
            <div className="kpbl-swarm-row">
              <Button
                size="xs"
                variant="solid"
                disabled={busy || !edit.brief.trim()}
                onClick={() => send({ kind: 'revise', id: run.id, ...edit })}
              >
                {l('更新分工并重新预览', 'Revise and preview')}
              </Button>
              <Button size="xs" variant="ghost" disabled={busy} onClick={() => setEdit(undefined)}>
                {l('放弃修改', 'Discard')}
              </Button>
            </div>
          </>
        ) : (
          <div className="kpbl-swarm-body">{t.brief}</div>
        )}

        {t.file && <code className="kpbl-swarm-code">{t.file}</code>}

        {hasMeta && (
          <div className="kpbl-swarm-meta">
            {t.model && (
              <span>
                {l('计划模型', 'Planned model')} · {t.model}
              </span>
            )}
            {t.agent && <span>Agent · {t.agent}</span>}
            {t.dependsOn.length > 0 && (
              <span>
                {l('依赖', 'Depends on')}{' '}
                {t.dependsOn
                  .map((k) => run.tasks.find((v) => v.id === k)?.member)
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
            {t.waitingFor && (
              <span>
                {l('等待', 'Waiting for')} @{t.waitingFor}
              </span>
            )}
            {t.retries > 0 && (
              <span>
                {l('返工', 'Revisions')} {t.retries}
              </span>
            )}
          </div>
        )}

        {hasActions && (
          <div className="kpbl-swarm-row">
            {preview && !isEditing && (
              <Button
                size="xs"
                variant="outline"
                disabled={busy || !!edit}
                onClick={() => setEdit({ member: t.member, brief: t.brief })}
              >
                {l('修改分工', 'Edit brief')}
              </Button>
            )}
            {t.childSessionId && onMember && (
              <Button size="xs" variant="outline" onClick={() => onMember(t.childSessionId!)}>
                {l('打开成员会话', 'Open member session')}
              </Button>
            )}
            {canRetry && (
              <Button
                size="xs"
                variant="solid"
                disabled={busy || run.syncPending}
                onClick={() => void send({ kind: 'retry', id: run.id, member: t.member })}
              >
                {l('重试成员', 'Retry worker')}
              </Button>
            )}
          </div>
        )}
      </article>
    );
  });
}
