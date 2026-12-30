import { useState } from 'react';
import type { Output, Params } from '../../shared/contracts.js';
import { Badge, Button, Select, SettingSection, TextArea, TextField } from '../ui/index.js';

type Action = Params<'bots.workbench'>['action'];
type Detail = NonNullable<Output<'bots.workbench'>['detail']>;

const op = () => crypto.randomUUID();
const CHANNEL_OPTIONS = [
  { value: 'feishu' as const, label: '飞书' },
  { value: 'slack' as const, label: 'Slack' },
];
const MODE_OPTIONS = [
  { value: 'readonly_qa' as const, label: '只读问答（patrol_readonly）' },
  { value: 'task_trigger' as const, label: '拥有者任务触发（强制本机审批）' },
];

/** 外部通道绑定管理与配置导入/导出子面板，使用统一 ui 原语。 */
export function BotSettingsExtras({
  detail,
  exportedJson,
  busy,
  send,
}: {
  detail: Detail;
  exportedJson?: string;
  busy: boolean;
  send: (action: Action) => Promise<boolean>;
}) {
  const [channel, setChannel] = useState<'feishu' | 'slack'>('feishu');
  const [chatId, setChatId] = useState('');
  const [threadId, setThreadId] = useState('');
  const [mode, setMode] = useState<'readonly_qa' | 'task_trigger'>('readonly_qa');
  const [allowNonOwner, setAllowNonOwner] = useState(false);
  const [importSlug, setImportSlug] = useState('');
  const [importJson, setImportJson] = useState('');

  const { botId, profileRevision } = detail;

  return (
    <div className="kpbl-settings-stack">
      <SettingSection
        title="外部通道绑定"
        info="将指定飞书或 Slack 聊天/话题绑定到当前助手；绑定期间暂停不会回落普通路由，任务触发强制本机审批。"
      >
        <div className="kpbl-setting-body">
          <div className="kpbl-form-grid-2">
            <div className="kpbl-field">
              <span className="kpbl-field-label">通道平台</span>
              <Select<'feishu' | 'slack'>
                aria-label="通道平台"
                value={channel}
                disabled={busy}
                options={CHANNEL_OPTIONS}
                onValueChange={setChannel}
              />
            </div>
            <div className="kpbl-field">
              <span className="kpbl-field-label">通道模式</span>
              <Select<'readonly_qa' | 'task_trigger'>
                aria-label="通道模式"
                value={mode}
                disabled={busy}
                options={MODE_OPTIONS}
                onValueChange={setMode}
              />
            </div>
            <TextField
              label="聊天 ID"
              mono
              placeholder="chatId（如 oc_xxx）"
              value={chatId}
              disabled={busy}
              onValueChange={setChatId}
            />
            <TextField
              label="话题 ID（可选）"
              mono
              placeholder="留空绑定整个聊天"
              value={threadId}
              disabled={busy}
              onValueChange={setThreadId}
            />
          </div>

          {mode === 'readonly_qa' && (
            <label className="kpbl-check-row">
              <input
                type="checkbox"
                checked={allowNonOwner}
                onChange={(e) => setAllowNonOwner(e.target.checked)}
              />
              <span>允许群内非拥有者发起只读问答</span>
            </label>
          )}

          <div className="kpbl-settings-actions">
            <Button
              variant="solid"
              disabled={busy || !chatId.trim()}
              onClick={async () => {
                if (
                  await send({
                    type: 'bindChannel',
                    botId,
                    operationId: op(),
                    revision: profileRevision,
                    channel,
                    chatId: chatId.trim(),
                    ...(threadId.trim() ? { threadId: threadId.trim() } : {}),
                    mode,
                    allowNonOwnerReadonly: mode === 'readonly_qa' ? allowNonOwner : false,
                  })
                ) {
                  setChatId('');
                  setThreadId('');
                }
              }}
            >
              绑定通道
            </Button>
          </div>
        </div>

        {detail.channels.length > 0 && (
          <div className="kpbl-setting-body">
            {detail.channels.map((c) => (
              <div key={c.bindingId} className="kpbl-pool-row">
                <div className="kpbl-pool-row-main">
                  <span>
                    {c.channel} · {c.chatId}
                    {c.threadId ? ` / ${c.threadId}` : '（整聊）'} ·{' '}
                    {c.mode === 'task_trigger' ? '任务触发' : '只读问答'}
                  </span>
                </div>
                <div className="kpbl-pool-row-actions">
                  <Badge tone={c.enabled ? 'success' : 'neutral'}>
                    {c.enabled ? '已绑定' : '已停用'}
                  </Badge>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      void send({
                        type: 'unbindChannel',
                        botId,
                        operationId: op(),
                        revision: profileRevision,
                        bindingId: c.bindingId,
                      })
                    }
                  >
                    解绑
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </SettingSection>

      <SettingSection
        title="配置导出与导入"
        info="仅导出脱敏职责与能力配置，不含凭据、路径或私有历史；导入的助手默认暂停且无项目授权。"
        actions={
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void send({ type: 'export', botId })}
          >
            导出脱敏模板 JSON
          </Button>
        }
      >
        <div className="kpbl-setting-body">
          {exportedJson && (
            <div className="kpbl-privacy-preview-box">
              <pre>{exportedJson}</pre>
            </div>
          )}
          <TextField
            label="导入新标识"
            mono
            placeholder="新助手 slug（如 ci-guard-copy）"
            value={importSlug}
            disabled={busy}
            onValueChange={setImportSlug}
          />
          <TextArea
            label="导入模板 JSON"
            rows={3}
            mono
            placeholder="粘贴导出的脱敏模板 JSON"
            value={importJson}
            disabled={busy}
            onValueChange={setImportJson}
          />
          <div className="kpbl-settings-actions">
            <Button
              variant="outline"
              disabled={busy || !importSlug.trim() || !importJson.trim()}
              onClick={async () => {
                if (
                  await send({
                    type: 'import',
                    operationId: op(),
                    slug: importSlug.trim(),
                    templateJson: importJson.trim(),
                  })
                ) {
                  setImportSlug('');
                  setImportJson('');
                }
              }}
            >
              从模板导入
            </Button>
          </div>
        </div>
      </SettingSection>
    </div>
  );
}
