import { useState } from 'react';
import type { Output, Params } from '../../shared/contracts.js';
import { Button, Select, SettingSection, TextArea, TextField } from '../ui/index.js';

type Action = Params<'bots.workbench'>['action'];
type View = Output<'bots.workbench'>;
type Detail = NonNullable<View['detail']>;
type Send = (action: Action) => Promise<boolean>;

const op = () => crypto.randomUUID();
const MODE_OPTIONS = [
  { value: 'Plan' as const, label: 'Plan（仅只读巡检）' },
  { value: 'Approval' as const, label: 'Approval（变更前确认）' },
  { value: 'Auto' as const, label: 'Auto（工作区内自主）' },
];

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
      <SettingSection
        title={detail ? '编辑职责' : '新建项目助手'}
        info="巡检仅可读取文件并提交建议；记忆提议需手动采纳。新助手仅授权当前项目且默认暂停。"
      >
        <div className="kpbl-setting-body">
          {!detail && templates.length > 0 && (
            <div className="kpbl-field">
              <span className="kpbl-field-label">快速起步模板</span>
              <div className="flex flex-wrap gap-2">
                {templates.map((t) => (
                  <Button
                    key={t.slug}
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => set(t)}
                  >
                    {t.name}
                  </Button>
                ))}
              </div>
            </div>
          )}

          <div className="kpbl-form-grid-2">
            {!detail && (
              <TextField
                label="标识"
                required
                mono
                value={draft.slug}
                disabled={busy}
                placeholder="例如：ci-guard"
                onValueChange={(slug) => set({ ...draft, slug })}
              />
            )}
            <TextField
              label="名称"
              required
              value={draft.name}
              disabled={busy}
              placeholder="例如：CI 守卫"
              onValueChange={(name) => set({ ...draft, name })}
            />
            {!detail && (
              <TextField
                label="派生自定义 Agent（可选）"
                mono
                value={agent}
                disabled={busy}
                placeholder="留空则独立创建"
                onValueChange={setAgent}
              />
            )}
            <div className="kpbl-field">
              <span className="kpbl-field-label">权限上限</span>
              <Select<Detail['maxMode']>
                aria-label="权限上限"
                value={draft.maxMode}
                disabled={busy}
                options={MODE_OPTIONS}
                onValueChange={(maxMode) => set({ ...draft, maxMode })}
              />
            </div>
          </div>

          <TextArea
            label="职责"
            required
            rows={5}
            value={draft.soul}
            disabled={busy}
            placeholder="描述该助手的长期职责与边界"
            onValueChange={(soul) => set({ ...draft, soul })}
          />

          <div className="kpbl-settings-actions">
            <Button type="submit" variant="solid" disabled={busy}>
              {detail ? '保存修改' : '创建助手'}
            </Button>
          </div>
        </div>
      </SettingSection>
    </form>
  );
}
