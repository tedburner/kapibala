import { useState } from 'react';
import type { Output, Params } from '../../shared/contracts.js';

type Action = Params<'bots.workbench'>['action'];
type View = Output<'bots.workbench'>;
type Detail = NonNullable<View['detail']>;
type Send = (action: Action) => Promise<boolean>;
const button =
  'rounded-md border border-[var(--border-subtle)] px-3 py-1.5 text-xs hover:bg-[var(--surface-hover)] disabled:opacity-50';
const field =
  'w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-canvas)] p-2 text-sm text-[var(--text-primary)]';
const op = () => crypto.randomUUID();
/** 新建和编辑共享配置校验，模板只在新建时填入，不覆盖现有授权。 */
export function Editor({
  templates,
  detail,
  send,
  busy,
}: { templates: View['templates']; detail?: Detail; send: Send; busy: boolean }) {
  const [draft, set] = useState({
    name: detail?.name ?? '',
    slug: detail?.slug ?? '',
    soul: detail?.soul ?? '',
    maxMode: detail?.maxMode ?? 'Approval',
  });
  const [agent, setAgent] = useState('');
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        const { name, soul, maxMode, slug } = draft;
        void send(
          detail
            ? {
                type: 'edit',
                botId: detail.botId,
                revision: detail.profileRevision,
                name,
                soul,
                maxMode,
                operationId: op(),
              }
            : {
                type: 'create',
                operationId: op(),
                name,
                slug,
                soul,
                maxMode,
                baseAgentId: agent.trim() || undefined,
              },
        );
      }}
    >
      <strong>{detail ? '编辑职责' : '新建项目助手'}</strong>
      {!detail && (
        <>
          <p>选择模板或填写职责。新助手只授权当前项目，创建后默认暂停。</p>
          <div className="flex flex-wrap gap-2">
            {templates.map((t) => (
              <button type="button" className={button} key={t.slug} onClick={() => set(t)}>
                {t.name}
              </button>
            ))}
          </div>
          <label className="block">
            标识
            <input
              required
              className={field}
              pattern="[a-z][a-z0-9\-]{0,47}"
              placeholder="ci-review"
              value={draft.slug}
              onChange={(e) => set({ ...draft, slug: e.target.value })}
            />
          </label>
          <label className="block">
            自定义 Agent（可选）
            <input className={field} value={agent} onChange={(e) => setAgent(e.target.value)} />
          </label>
        </>
      )}
      <label className="block">
        名称
        <input
          required
          maxLength={128}
          className={field}
          value={draft.name}
          onChange={(e) => set({ ...draft, name: e.target.value })}
        />
      </label>
      <label className="block">
        职责
        <textarea
          required
          rows={5}
          maxLength={25000}
          className={field}
          value={draft.soul}
          onChange={(e) => set({ ...draft, soul: e.target.value })}
        />
      </label>
      <label className="block">
        权限上限
        <select
          className={field}
          value={draft.maxMode}
          onChange={(e) => set({ ...draft, maxMode: e.target.value as Detail['maxMode'] })}
        >
          {['Plan', 'Approval', 'Auto'].map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
      </label>
      <p className="text-xs text-[var(--text-secondary)]">
        巡检仅可读取文件并提交建议。记忆提议需手动采纳。
      </p>
      <button type="submit" className={button} disabled={busy}>
        {detail ? '保存修改' : '创建助手'}
      </button>
    </form>
  );
}
