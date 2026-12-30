import type { ProfileDraft } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import { Button, Switch, TextField } from '../../ui/index.js';
import {
  CONTEXT_WINDOW_PRESETS,
  OUTPUT_TOKEN_PRESETS,
  formatTokenPreset,
} from './provider-model-helpers.js';

/** 模型容量预设只回填当前草稿，保存时沿用外层表单的字段校验与提交逻辑。 */
export function ModelAdvancedSettings({
  draft,
  busy,
  customMode,
  patchDraft,
}: {
  readonly draft: ProfileDraft;
  readonly busy: boolean;
  readonly customMode: boolean;
  readonly patchDraft: <K extends keyof ProfileDraft>(field: K, value: ProfileDraft[K]) => void;
}) {
  const { t } = useI18n();
  return (
    <details className="kpbl-accordion-form">
      <summary className="kpbl-field-label">{t('providers.advanced')}</summary>
      <div className="kpbl-dialog-stack">
        {customMode ? (
          <>
            <TextField
              type="number"
              label={t('providers.window')}
              value={draft.contextWindow ?? ''}
              disabled={busy}
              description={t('providers.windowHint')}
              onValueChange={(val) => patchDraft('contextWindow', val ? Number(val) : undefined)}
            />
            <fieldset className="kpbl-preset-row">
              <legend className="kpbl-sr-only">{t('providers.windowPresets')}</legend>
              {CONTEXT_WINDOW_PRESETS.map((tokens) => (
                <Button
                  key={tokens}
                  variant={draft.contextWindow === tokens ? 'solid' : 'outline'}
                  size="xs"
                  disabled={busy}
                  aria-pressed={draft.contextWindow === tokens}
                  onClick={() => patchDraft('contextWindow', tokens)}
                >
                  {formatTokenPreset(tokens)}
                </Button>
              ))}
            </fieldset>
          </>
        ) : null}
        <TextField
          type="number"
          label={t('providers.output')}
          value={draft.maxOutputTokens ?? ''}
          disabled={busy}
          onValueChange={(val) => patchDraft('maxOutputTokens', val ? Number(val) : undefined)}
        />
        <fieldset className="kpbl-preset-row">
          <legend className="kpbl-sr-only">{t('providers.outputPresets')}</legend>
          {OUTPUT_TOKEN_PRESETS.map((tokens) => (
            <Button
              key={tokens}
              variant={draft.maxOutputTokens === tokens ? 'solid' : 'outline'}
              size="xs"
              disabled={busy}
              aria-pressed={draft.maxOutputTokens === tokens}
              onClick={() => patchDraft('maxOutputTokens', tokens)}
            >
              {formatTokenPreset(tokens)}
            </Button>
          ))}
        </fieldset>
        <Switch
          label={t('providers.reasoning')}
          checked={draft.supportsThinking ?? false}
          disabled={busy}
          onCheckedChange={(checked) => patchDraft('supportsThinking', checked)}
        />
      </div>
    </details>
  );
}
