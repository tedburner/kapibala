import { useEffect, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import { Badge, Button } from '../../ui/index.js';

type PrivacyConfig = Output<'privacy.get'>['config'];
type PreviewResult = Output<'privacy.preview'>;

/** 隐私脱敏与离线试测设置页 Props。 */
export interface PrivacyPageProps {
  readonly hostDown: boolean;
  readonly report?: (message: string) => void;
}

/**
 * 本地透明隐私脱敏设置页：管理全局脱敏开关、内置规则大类、自定义敏感词、
 * 免脱敏厂商白名单、视觉桥原图门禁，以及零网络请求的本地实时脱敏/回填试测沙盒。
 */
export function PrivacyPage({ hostDown, report }: PrivacyPageProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [config, setConfig] = useState<PrivacyConfig>({
    enabled: false,
    secrets: true,
    pii: true,
    customWords: [],
    wordsAnyCase: false,
    wordsWhole: false,
    unredactedProviders: ['ollama'],
    allowRawImagesToVision: false,
  });
  const [wordsInput, setWordsInput] = useState('');
  const [unredactedInput, setUnredactedInput] = useState('ollama');
  const [saving, setSaving] = useState(false);
  const [sampleText, setSampleText] = useState(
    '连接 postgres://admin:DemoPass99@10.0.1.8/db 使用 sk-proj-1234567890abcdefghijklmnop 联系 alice@example.com',
  );
  const [preview, setPreview] = useState<PreviewResult | null>(null);

  useEffect(() => {
    let active = true;
    void window.kapibala.v0115
      .getPrivacy()
      .then((res) => {
        if (!active) return;
        setConfig(res.config);
        setWordsInput((res.config.customWords ?? []).join(', '));
        setUnredactedInput((res.config.unredactedProviders ?? ['ollama']).join(', '));
      })
      .catch((err) => report?.(String(err)));
    return () => {
      active = false;
    };
  }, [report]);

  const buildPayload = (): PrivacyConfig => ({
    ...config,
    customWords: wordsInput
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean),
    unredactedProviders: unredactedInput
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean),
  });

  const handleSave = async () => {
    setSaving(true);
    try {
      const next = buildPayload();
      const res = await window.kapibala.v0115.savePrivacy({ config: next });
      setConfig(res.config);
      report?.(isEn ? 'Privacy redaction settings saved.' : '隐私脱敏配置已保存（仅全局生效）。');
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handlePreview = async () => {
    try {
      const res = await window.kapibala.v0115.previewPrivacy({
        sampleText,
        config: buildPayload(),
      });
      setPreview(res);
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="kpbl-settings-stack" data-testid="settings-privacy-page">
      <section className="kpbl-settings-section">
        <div className="kpbl-settings-section-head">
          <h3>{isEn ? 'Transparent Pre-Model Privacy Redaction' : '发模型前本地透明隐私脱敏'}</h3>
          <Badge tone={config.enabled ? 'success' : 'neutral'}>
            {config.enabled
              ? isEn
                ? 'Enabled · Fail-Closed'
                : '已开启 · Fail-Closed'
              : isEn
                ? 'Disabled'
                : '未开启'}
          </Badge>
        </div>
        <p className="kpbl-settings-hint">
          {isEn
            ? 'Replaces secrets and PII with deterministic per-session HMAC placeholders before sending to models, and restores them losslessly in streams & tool calls. Raw values stay in memory only.'
            : '在发往模型前将密钥与个人敏感信息替换为会话内确定性 HMAC 占位符（保住 Prompt Cache），响应流与工具参数自动无损回填；原值仅驻内存零落盘，异常严格 Fail-Closed 阻断。'}
        </p>

        <div className="kpbl-settings-toggles">
          <label className="kpbl-check-row">
            <input
              type="checkbox"
              checked={config.enabled}
              disabled={hostDown}
              onChange={(e) => setConfig((c) => ({ ...c, enabled: e.target.checked }))}
            />
            <span>
              {isEn ? 'Enable transparent privacy redaction' : '启用发模型前透明隐私脱敏'}
            </span>
          </label>
          <label className="kpbl-check-row">
            <input
              type="checkbox"
              checked={config.secrets !== false}
              disabled={hostDown}
              onChange={(e) => setConfig((c) => ({ ...c, secrets: e.target.checked }))}
            />
            <span>
              {isEn
                ? 'Redact API keys, private keys, JWT & DB passwords'
                : '脱敏 API Key、PEM 私钥、JWT 与数据库连接串密码'}
            </span>
          </label>
          <label className="kpbl-check-row">
            <input
              type="checkbox"
              checked={config.pii !== false}
              disabled={hostDown}
              onChange={(e) => setConfig((c) => ({ ...c, pii: e.target.checked }))}
            />
            <span>
              {isEn
                ? 'Redact email, phone, ID card, bank card & private IPs'
                : '脱敏邮箱、手机号、身份证、银行卡号与内网 IP'}
            </span>
          </label>
          <label className="kpbl-check-row">
            <input
              type="checkbox"
              checked={config.allowRawImagesToVision === true}
              disabled={hostDown}
              onChange={(e) =>
                setConfig((c) => ({ ...c, allowRawImagesToVision: e.target.checked }))
              }
            />
            <span>
              {isEn
                ? 'Allow Vision Bridge to send raw images when redaction is on'
                : '脱敏开启时允许视觉桥发送原始图片（默认关闭以防截图泄密）'}
            </span>
          </label>
        </div>

        <label className="kpbl-field">
          <span>
            {isEn
              ? 'Custom sensitive words (comma-separated)'
              : '自定义敏感词（逗号分隔，如项目代号/客户名）'}
          </span>
          <input
            type="text"
            className="kpbl-input"
            value={wordsInput}
            disabled={hostDown}
            onChange={(e) => setWordsInput(e.target.value)}
            placeholder="ProjectApollo, internal.corp"
          />
        </label>

        <label className="kpbl-field">
          <span>
            {isEn
              ? 'Unredacted trusted providers (comma-separated)'
              : '免脱敏信任厂商/模型 ID（如本地 ollama）'}
          </span>
          <input
            type="text"
            className="kpbl-input"
            value={unredactedInput}
            disabled={hostDown}
            onChange={(e) => setUnredactedInput(e.target.value)}
            placeholder="ollama"
          />
        </label>

        <div className="kpbl-settings-actions">
          <Button variant="solid" disabled={hostDown || saving} onClick={() => void handleSave()}>
            {saving
              ? isEn
                ? 'Saving…'
                : '保存中…'
              : isEn
                ? 'Save Privacy Settings'
                : '保存隐私配置'}
          </Button>
        </div>
      </section>

      <section className="kpbl-settings-section">
        <div className="kpbl-settings-section-head">
          <h3>{isEn ? 'Offline Redaction Sandbox' : '离线脱敏与回填试测对照'}</h3>
          <Button
            size="sm"
            variant="outline"
            disabled={hostDown}
            onClick={() => void handlePreview()}
          >
            {isEn ? 'Run Local Test' : '本地试测（零联网）'}
          </Button>
        </div>
        <textarea
          className="kpbl-textarea"
          rows={3}
          value={sampleText}
          onChange={(e) => setSampleText(e.target.value)}
        />
        {preview ? (
          <div className="kpbl-privacy-preview-box">
            <div>
              <strong>{isEn ? 'Outbound to Model:' : '发往模型的脱敏文本：'}</strong>
              <pre>{preview.redactedText}</pre>
            </div>
            <div>
              <strong>{isEn ? 'Restored Locally:' : '本地无损回填文本：'}</strong>
              <pre>{preview.restoredText}</pre>
            </div>
            <p className="kpbl-settings-hint">
              {isEn
                ? `Matched ${preview.summary.totalEntries} unique items (Secrets: ${preview.summary.secretHits}, PII: ${preview.summary.piiHits}, Custom: ${preview.summary.customHits}).`
                : `共命中 ${preview.summary.totalEntries} 项敏感值（密钥 ${preview.summary.secretHits} · 个人隐私 ${preview.summary.piiHits} · 自定义 ${preview.summary.customHits}），原值仅驻内存。`}
            </p>
          </div>
        ) : null}
      </section>
    </div>
  );
}
