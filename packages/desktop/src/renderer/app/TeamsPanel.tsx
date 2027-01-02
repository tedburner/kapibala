import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopAPI, Output, Params } from '../../shared/contracts.js';
import { Badge, Button, Select, TextArea, TextField } from '../ui/index.js';

type Action = Params<'teams.workbench'>['action'];
type View = Output<'teams.workbench'>;

const statusLabel = { active: '已启用', paused: '已暂停', archived: '已归档' } as const;
const op = () => crypto.randomUUID();

/** 固定团队与多 Bot 群聊本地工作台面板：支持建队、A+B 群聊调度、一键 Stop、重试与共享知识审核。 */
export function TeamsPanel({ api, workspaceId }: { api: DesktopAPI; workspaceId: string }) {
  const [view, setView] = useState<View>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [draftName, setDraftName] = useState('');
  const [draftSlug, setDraftSlug] = useState('');
  const [draftLeadBotId, setDraftLeadBotId] = useState('');
  const [creating, setCreating] = useState(false);
  const [message, setMessage] = useState('');
  const [threadTitle, setThreadTitle] = useState('');
  const seq = useRef(0);
  const selectedTeam = useRef<string | undefined>(undefined);
  const selectedThread = useRef<string | undefined>(undefined);

  const send = useCallback(
    async (action: Action) => {
      const token = ++seq.current;
      setError('');
      setBusy(true);
      try {
        if (!api.teams) throw Error('UNAVAILABLE');
        const next = await api.teams({ workspaceId, action });
        if (token !== seq.current) return false;
        selectedTeam.current = next.detail?.teamId;
        selectedThread.current = next.detail?.selectedThreadId;
        setView(next);
        if (action.type === 'create') {
          setCreating(false);
          setDraftName('');
          setDraftSlug('');
          setDraftLeadBotId('');
        }
        return true;
      } catch (err) {
        if (token === seq.current) {
          setError(err instanceof Error ? err.message : '操作未完成，请刷新后重试。');
        }
        return false;
      } finally {
        if (token === seq.current) setBusy(false);
      }
    },
    [api, workspaceId],
  );

  useEffect(() => {
    void send({ type: 'read' });
    return () => {
      seq.current++;
    };
  }, [send]);

  const detail = view?.detail;
  const activeThread = detail?.threads.find((t) => t.threadId === detail.selectedThreadId);
  const currentMode = activeThread?.dispatchMode ?? detail?.defaultChatDispatchMode ?? 'lead_only';

  return (
    <div className="kpbl-bot-layout">
      <aside className="kpbl-bot-sidebar space-y-2">
        <div className="flex gap-2">
          <Button size="sm" variant="solid" disabled={busy} onClick={() => setCreating(true)}>
            新建团队
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void send({
                type: 'read',
                teamId: selectedTeam.current,
                threadId: selectedThread.current,
              })
            }
          >
            刷新
          </Button>
        </div>
        {view?.teams.map((t) => (
          <button
            type="button"
            key={t.teamId}
            className="kpbl-bot-record w-full text-left"
            data-active={detail?.teamId === t.teamId}
            onClick={() => void send({ type: 'read', teamId: t.teamId })}
          >
            <div className="flex items-center justify-between gap-2">
              <strong className="truncate text-sm">{t.name}</strong>
              <Badge>{statusLabel[t.status]}</Badge>
            </div>
            <div className="text-xs text-[var(--kpbl-ink-muted)]">
              {t.memberCount} 成员 · {t.defaultFormation}
            </div>
          </button>
        ))}
      </aside>

      <section className="flex-1 space-y-3 overflow-y-auto p-1">
        {error && (
          <p role="alert" className="kpbl-settings-error">
            {error}
          </p>
        )}
        {creating && (
          <div className="kpbl-bot-record space-y-2">
            <TextField
              label="团队名称"
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
            />
            <TextField
              label="团队标识 (slug)"
              value={draftSlug}
              onChange={(e) => setDraftSlug(e.target.value)}
            />
            <TextField
              label="负责人 Bot ID"
              value={draftLeadBotId}
              onChange={(e) => setDraftLeadBotId(e.target.value)}
            />
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="solid"
                disabled={busy || !draftName.trim() || !draftSlug.trim() || !draftLeadBotId.trim()}
                onClick={() =>
                  void send({
                    type: 'create',
                    operationId: op(),
                    name: draftName.trim(),
                    slug: draftSlug.trim().toLowerCase(),
                    leadMemberKey: 'arch',
                    members: [
                      {
                        memberKey: 'arch',
                        handle: 'arch',
                        roleTitle: '负责人',
                        kind: 'bot',
                        botId: draftLeadBotId.trim(),
                      },
                    ],
                  })
                }
              >
                保存团队
              </Button>
              <Button size="sm" variant="outline" onClick={() => setCreating(false)}>
                取消
              </Button>
            </div>
          </div>
        )}

        {detail && !creating && (
          <>
            <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--kpbl-line-subtle)] pb-2">
              <div>
                <h3 className="text-base font-semibold">{detail.name}</h3>
                <p className="text-xs text-[var(--kpbl-ink-muted)]">
                  阵型：{detail.defaultFormation} · 成员：
                  {detail.members.map((m) => `@${m.handle}`).join(' ')}
                </p>
              </div>
              <div className="flex gap-2">
                {detail.status === 'paused' && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void send({
                        type: 'status',
                        operationId: op(),
                        teamId: detail.teamId,
                        revision: detail.revision,
                        status: 'active',
                      })
                    }
                  >
                    恢复
                  </Button>
                )}
                {detail.status === 'active' && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void send({
                        type: 'status',
                        operationId: op(),
                        teamId: detail.teamId,
                        revision: detail.revision,
                        status: 'paused',
                      })
                    }
                  >
                    暂停
                  </Button>
                )}
              </div>
            </header>

            <div className="flex flex-wrap items-end gap-2">
              {detail.threads.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {detail.threads.map((th) => (
                    <Button
                      key={th.threadId}
                      size="sm"
                      variant={th.threadId === activeThread?.threadId ? 'solid' : 'outline'}
                      disabled={busy}
                      onClick={() =>
                        void send({ type: 'read', teamId: detail.teamId, threadId: th.threadId })
                      }
                    >
                      {th.title}
                    </Button>
                  ))}
                </div>
              )}
              <TextField
                label="新群聊主题"
                value={threadTitle}
                onChange={(e) => setThreadTitle(e.target.value)}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !threadTitle.trim()}
                onClick={async () => {
                  const ok = await send({
                    type: 'createThread',
                    operationId: op(),
                    teamId: detail.teamId,
                    title: threadTitle.trim(),
                  });
                  if (ok) setThreadTitle('');
                }}
              >
                新建群聊
              </Button>
              {activeThread && (
                <Select
                  aria-label="调度模式"
                  value={currentMode}
                  options={[
                    { value: 'lead_only', label: 'A · 负责人主理' },
                    { value: 'triage', label: 'B · 智能分流' },
                  ]}
                  onValueChange={(v) =>
                    void send({
                      type: 'setThreadMode',
                      operationId: op(),
                      teamId: detail.teamId,
                      threadId: activeThread.threadId,
                      dispatchMode: v as 'lead_only' | 'triage',
                    })
                  }
                />
              )}
            </div>

            {activeThread && (
              <div className="space-y-2">
                <div className="max-h-64 space-y-2 overflow-y-auto rounded border border-[var(--kpbl-line-subtle)] p-2">
                  {detail.messages.length === 0 && (
                    <p className="text-xs text-[var(--kpbl-ink-muted)]">
                      暂无群聊消息（群聊为只读讨论边界，可用 @成员 指定回复）。
                    </p>
                  )}
                  {detail.messages.map((m) => (
                    <div key={m.messageId} className="text-sm">
                      <strong>{m.senderName}</strong>:{' '}
                      <span className="whitespace-pre-wrap">{m.body}</span>
                    </div>
                  ))}
                </div>
                <TextArea
                  label="发送消息"
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                />
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="solid"
                    disabled={busy || !message.trim()}
                    onClick={async () => {
                      const ok = await send({
                        type: 'post',
                        operationId: op(),
                        teamId: detail.teamId,
                        threadId: activeThread.threadId,
                        body: message.trim(),
                      });
                      if (ok) setMessage('');
                    }}
                  >
                    发送
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void send({
                        type: 'stop',
                        operationId: op(),
                        teamId: detail.teamId,
                        threadId: activeThread.threadId,
                      })
                    }
                  >
                    Stop
                  </Button>
                </div>
                {detail.turns
                  .filter((t) => t.status === 'interrupted' || t.status === 'failed')
                  .map((t) => (
                    <div key={t.turnId} className="flex items-center justify-between text-xs">
                      <span>
                        {t.memberKey} ({t.status}
                        {t.reasonCode ? `: ${t.reasonCode}` : ''})
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          void send({
                            type: 'retry',
                            operationId: op(),
                            teamId: detail.teamId,
                            threadId: activeThread.threadId,
                            turnId: t.turnId,
                          })
                        }
                      >
                        重试
                      </Button>
                    </div>
                  ))}
              </div>
            )}

            {detail.proposals.filter((p) => p.status === 'pending').length > 0 && (
              <div className="space-y-2 border-t border-[var(--kpbl-line-subtle)] pt-2">
                <h4 className="text-xs font-semibold">待审团队共享知识</h4>
                {detail.proposals
                  .filter((p) => p.status === 'pending')
                  .map((p) => (
                    <div key={p.proposalId} className="kpbl-bot-record space-y-1 text-xs">
                      <p className="font-medium">{p.rationale}</p>
                      <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded border border-[var(--kpbl-line-subtle)] p-1">
                        {p.proposedMarkdown}
                      </pre>
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          variant="solid"
                          disabled={busy}
                          onClick={() =>
                            void send({
                              type: 'proposal',
                              operationId: op(),
                              teamId: detail.teamId,
                              proposalId: p.proposalId,
                              decision: 'apply',
                            })
                          }
                        >
                          采纳
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void send({
                              type: 'proposal',
                              operationId: op(),
                              teamId: detail.teamId,
                              proposalId: p.proposalId,
                              decision: 'reject',
                            })
                          }
                        >
                          拒绝
                        </Button>
                      </div>
                    </div>
                  ))}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
