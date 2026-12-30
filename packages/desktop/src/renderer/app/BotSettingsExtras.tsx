import { useState } from 'react';
import type { Output, Params } from '../../shared/contracts.js';

type Action = Params<'bots.workbench'>['action'];
type Detail = NonNullable<Output<'bots.workbench'>['detail']>;

const button =
  'rounded-md border border-[var(--border-subtle)] px-3 py-1.5 text-xs hover:bg-[var(--surface-hover)] disabled:opacity-50';
const field =
  'w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-canvas)] p-2 text-sm text-[var(--text-primary)]';
const row = 'space-y-2 border-b border-[var(--border-subtle)] py-3 text-sm break-words';
const op = () => crypto.randomUUID();

/** 外部通道绑定管理与配置导入/导出子面板，避免单文件超长。 */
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
    <div className="space-y-4 border-t border-[var(--border-subtle)] pt-3">
      <div className="space-y-2">
        <strong>外部通道绑定</strong>
        <div className="grid gap-2 sm:grid-cols-2">
          <select
            aria-label="通道平台"
            className={field}
            value={channel}
            onChange={(e) => setChannel(e.target.value as 'feishu' | 'slack')}
          >
            <option value="feishu">飞书</option>
            <option value="slack">Slack</option>
          </select>
          <select
            aria-label="通道模式"
            className={field}
            value={mode}
            onChange={(e) => setMode(e.target.value as 'readonly_qa' | 'task_trigger')}
          >
            <option value="readonly_qa">只读问答（patrol_readonly）</option>
            <option value="task_trigger">拥有者任务触发（强制本机审批）</option>
          </select>
        </div>
        <input
          aria-label="聊天 ID"
          className={field}
          placeholder="聊天 ID（chatId）"
          value={chatId}
          onChange={(e) => setChatId(e.target.value)}
        />
        <input
          aria-label="话题 ID（可选）"
          className={field}
          placeholder="话题 ID（留空绑定整个聊天）"
          value={threadId}
          onChange={(e) => setThreadId(e.target.value)}
        />
        {mode === 'readonly_qa' && (
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={allowNonOwner}
              onChange={(e) => setAllowNonOwner(e.target.checked)}
            />
            允许群内非拥有者发起只读问答
          </label>
        )}
        <button
          type="button"
          className={button}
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
        </button>
        {detail.channels.map((c) => (
          <div key={c.bindingId} className={row}>
            <span>
              {c.channel} · {c.chatId}
              {c.threadId ? ` / ${c.threadId}` : '（整聊）'} ·{' '}
              {c.mode === 'task_trigger' ? '任务触发' : '只读问答'}
            </span>
            <button
              type="button"
              className={`${button} ml-2`}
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
            </button>
          </div>
        ))}
      </div>

      <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
        <strong>配置导出与导入</strong>
        <div>
          <button
            type="button"
            className={button}
            disabled={busy}
            onClick={() => void send({ type: 'export', botId })}
          >
            导出脱敏模板 JSON
          </button>
        </div>
        {exportedJson && (
          <pre className="max-h-40 overflow-auto rounded border border-[var(--border-subtle)] p-2 text-xs whitespace-pre-wrap break-all">
            {exportedJson}
          </pre>
        )}
        <input
          aria-label="导入新标识"
          className={field}
          placeholder="新助手 slug（如 ci-guard-copy）"
          value={importSlug}
          onChange={(e) => setImportSlug(e.target.value)}
        />
        <textarea
          aria-label="导入模板 JSON"
          className={field}
          rows={3}
          placeholder="粘贴导出的脱敏模板 JSON（导入后默认暂停且无项目授权）"
          value={importJson}
          onChange={(e) => setImportJson(e.target.value)}
        />
        <button
          type="button"
          className={button}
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
        </button>
      </div>
    </div>
  );
}
