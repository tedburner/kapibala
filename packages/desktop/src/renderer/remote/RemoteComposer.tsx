import { type KeyboardEvent, useEffect, useMemo, useState } from 'react';
import { Badge, Button, Icon, Select, TextArea } from '../ui/index.js';
import type { RemoteTranslate } from './RemoteThreadView.js';
import type { RemoteModelEntry } from './useRemoteClient.js';

export interface RemoteComposerProps {
  readonly hostLabel?: string;
  readonly models: readonly RemoteModelEntry[];
  readonly defaultModelId?: string;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly t: RemoteTranslate;
  readonly onSend: (text: string, modelId?: string) => Promise<boolean>;
}

/**
 * 远程输入区：文字与模型选择。
 * 前置约束：只有已附着会话且主机授予发送权限时才可用；模型必须来自主机当前目录，
 *   选中后按目录修订号一并提交，目录已变时主机拒绝而不是静默换模型。
 * 设计取舍：不提供附件、命令与技能入口——这些能力需要主机本机文件系统或交互，
 *   远程首版只承诺「续发文字」这一条写路径。
 */
export function RemoteComposer({
  hostLabel,
  models,
  defaultModelId,
  disabled,
  busy,
  t,
  onSend,
}: RemoteComposerProps) {
  const [draft, setDraft] = useState('');
  const [modelId, setModelId] = useState<string>('');
  useEffect(() => {
    if (modelId && !models.some((item) => item.id === modelId)) setModelId('');
  }, [modelId, models]);
  const options = useMemo(
    () => [
      { value: '', label: t('remote.window.followSession') },
      ...models.map((model) => ({ value: model.id, label: model.name })),
    ],
    [models, t],
  );
  const canSend = !disabled && !busy && draft.trim().length > 0;

  async function submit(): Promise<void> {
    const text = draft.trim();
    if (!text || disabled || busy) return;
    const ok = await onSend(text, modelId || undefined);
    if (ok) {
      setDraft('');
      setModelId('');
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    void submit();
  }

  return (
    <div className="kpbl-remote-composer">
      <TextArea
        aria-label={t('remote.window.composerPlaceholder')}
        autoGrow
        rows={2}
        value={draft}
        placeholder={
          disabled ? t('remote.window.composerDisabled') : t('remote.window.composerPlaceholder')
        }
        disabled={disabled || busy}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className="kpbl-remote-composer-actions">
        {hostLabel ? (
          <Badge tone="info">
            <Icon name="hard-drives" size={12} />
            <span>{hostLabel}</span>
          </Badge>
        ) : null}
        <Select
          aria-label={t('remote.window.model')}
          size="xs"
          variant="ghost"
          value={modelId}
          options={options}
          disabled={disabled || busy || models.length === 0}
          onValueChange={setModelId}
        />
        {modelId && modelId !== defaultModelId ? (
          <span className="kpbl-remote-message-state">{t('remote.window.modelOnce')}</span>
        ) : null}
        <Button
          variant="solid"
          size="sm"
          loading={busy}
          disabled={!canSend}
          onClick={() => void submit()}
        >
          {t('remote.window.send')}
        </Button>
      </div>
    </div>
  );
}
