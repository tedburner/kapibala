import { useEffect, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import {
  Badge,
  Button,
  SettingRow,
  SettingSection,
  Switch,
  TextArea,
  TextField,
} from '../../ui/index.js';

type PrivacyConfig = Output<'privacy.get'>['config'];
type PreviewResult = Output<'privacy.preview'>;

/** 隐私脱敏与离线试测设置页 Props。 */
export interface PrivacyPageProps {
  readonly hostDown: boolean;
  readonly report?: (message: string) => void;
}

/**
 * 本地透明隐私脱敏设置页：管理全局脱敏总开关、内置规则大类、自定义敏感词、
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
    unredactedProviders: [],
    allowRawImagesToVision: false,
  });
  const [wordsInput, setWordsInput] = useState('');
  const [unredactedInput, setUnredactedInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [sampleText, setSampleText] = useState(
    '连接 postgres://admin:DemoPass99@10.0.1.8/db 使用 sk-test-1234567890abcdef 联系 alice@example.com',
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
        // 严格按后端返回展示，不擅自回填默认白名单，避免保存其他项时悄悄新增豁免厂商。
        setUnredactedInput((res.config.unredactedProviders ?? []).join(', '));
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
      setWordsInput((res.config.customWords ?? []).join(', '));
      setUnredactedInput((res.config.unredactedProviders ?? []).join(', '));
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
      <SettingSection
        title={isEn ? 'Pre-Model Privacy Redaction' : '发模型前本地透明隐私脱敏'}
        description={
          isEn
            ? 'Replaces secrets and PII with deterministic per-session HMAC placeholders before sending to models, and restores them losslessly locally. Raw values stay in memory only.'
            : '在发往模型前将密钥与个人敏感信息替换为会话内确定性 HMAC 占位符（保住 Prompt Cache），响应流与工具参数自动无损回填；原值仅驻内存零落盘，异常严格 Fail-Closed 阻断。'
        }
        actions={
          <Badge tone={config.enabled ? 'success' : 'neutral'}>
            {config.enabled
              ? isEn
                ? 'Enabled · Fail-Closed'
                : '已开启 · Fail-Closed'
              : isEn
                ? 'Disabled'
                : '未开启'}
          </Badge>
        }
      >
        <SettingRow
          title={isEn ? 'Auto-redact before sending to models' : '发往模型前自动脱敏'}
          description={
            isEn
              ? 'Master switch applying to all non-exempt models.'
              : '全局总开关；开启后对所有未豁免的远端模型自动执行脱敏与回填。'
          }
          control={
            <Switch
              aria-label={isEn ? 'Auto-redact before sending to models' : '发往模型前自动脱敏'}
              checked={config.enabled}
              disabled={hostDown}
              onCheckedChange={(checked) => setConfig((c) => ({ ...c, enabled: checked }))}
            />
          }
        />

        <SettingRow
          title={isEn ? 'Secrets & Credentials' : '密钥与凭据'}
          description={
            isEn
              ? 'API keys, PEM private keys, JWT tokens, and database connection passwords.'
              : '自动识别 API Key、PEM 私钥、JWT 令牌与数据库连接串密码。'
          }
          control={
            <Switch
              aria-label={isEn ? 'Secrets & Credentials' : '密钥与凭据'}
              checked={config.secrets !== false}
              disabled={hostDown}
              onCheckedChange={(checked) => setConfig((c) => ({ ...c, secrets: checked }))}
            />
          }
        />

        <SettingRow
          title={isEn ? 'Personal Identifiable Information (PII)' : '个人隐私信息'}
          description={
            isEn
              ? 'Email addresses, phone numbers, ID cards, bank cards, and private IP addresses.'
              : '自动识别邮箱、手机号、身份证号、银行卡号与内网 IP 地址。'
          }
          control={
            <Switch
              aria-label={isEn ? 'Personal Identifiable Information (PII)' : '个人隐私信息'}
              checked={config.pii !== false}
              disabled={hostDown}
              onCheckedChange={(checked) => setConfig((c) => ({ ...c, pii: checked }))}
            />
          }
        />

        <div className="kpbl-setting-body">
          <TextField
            label={isEn ? 'Custom Sensitive Words' : '自定义敏感词'}
            value={wordsInput}
            disabled={hostDown}
            onValueChange={setWordsInput}
            description={
              isEn
                ? 'Comma-separated project codenames, customer names, or internal domains.'
                : '使用逗号分隔（如项目代号、客户名、内网域名）。'
            }
            placeholder="ProjectApollo, internal.corp"
          />
        </div>
      </SettingSection>

      <SettingSection
        title={isEn ? 'Exceptions & Authorization' : '例外与授权'}
        description={
          isEn
            ? 'Control which trusted local models bypass redaction and whether raw images may be sent to Vision Bridge.'
            : '管理可信本地模型的免脱敏白名单，以及开启脱敏时是否允许视觉桥外发原始图片。'
        }
      >
        <div className="kpbl-setting-body">
          <TextField
            label={isEn ? 'Unredacted Trusted Providers / Model IDs' : '免脱敏模型 / 厂商白名单'}
            mono
            value={unredactedInput}
            disabled={hostDown}
            onValueChange={setUnredactedInput}
            description={
              isEn
                ? 'Comma-separated provider categories or profile IDs (e.g. ollama). Leave blank to redact all models.'
                : '逗号分隔的厂商名或模型 Profile ID（如本地 ollama）；留空表示对所有模型一律脱敏。'
            }
            placeholder="ollama"
          />
        </div>

        <SettingRow
          title={isEn ? 'Allow Raw Images to Vision Bridge' : '允许原始图片外发至视觉桥'}
          description={
            isEn
              ? 'Disabled by default when privacy redaction is active to prevent leaking sensitive screenshots.'
              : '开启脱敏时默认阻断原始图片外发，防止截图中的敏感文本绕过脱敏。'
          }
          control={
            <Switch
              aria-label={isEn ? 'Allow Raw Images to Vision Bridge' : '允许原始图片外发至视觉桥'}
              checked={config.allowRawImagesToVision === true}
              disabled={hostDown}
              onCheckedChange={(checked) =>
                setConfig((c) => ({ ...c, allowRawImagesToVision: checked }))
              }
            />
          }
        >
          {config.allowRawImagesToVision === true ? (
            <p className="kpbl-privacy-warning">
              {isEn
                ? 'Warning: Raw images sent to the Vision Bridge model may contain unredacted sensitive information.'
                : '风险提示：开启后发往视觉桥模型的原始图片可能包含未经脱敏处理的敏感信息。'}
            </p>
          ) : null}
        </SettingRow>

        <div className="kpbl-setting-body">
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
        </div>
      </SettingSection>

      <SettingSection
        title={isEn ? 'Offline Redaction Sandbox' : '离线脱敏与回填试测'}
        description={
          isEn
            ? 'Test your current rules locally with zero network requests.'
            : '完全在本地运行的脱敏与无损回填对照沙盒，不产生任何网络请求。'
        }
        actions={
          <Button
            size="sm"
            variant="outline"
            disabled={hostDown}
            onClick={() => void handlePreview()}
          >
            {isEn ? 'Run Local Test' : '本地试测（零联网）'}
          </Button>
        }
      >
        <div className="kpbl-setting-body">
          <TextArea
            label={isEn ? 'Sample Input' : '测试文本'}
            rows={3}
            value={sampleText}
            onValueChange={setSampleText}
          />
          {preview ? (
            <div className="kpbl-privacy-preview-box">
              <div className="kpbl-privacy-preview-grid">
                <div>
                  <strong>{isEn ? 'Outbound to Model' : '发往模型的脱敏结果'}</strong>
                  <pre>{preview.redactedText}</pre>
                </div>
                <div>
                  <strong>{isEn ? 'Restored Locally' : '本地无损回填结果'}</strong>
                  <pre>{preview.restoredText}</pre>
                </div>
              </div>
              <p className="kpbl-settings-hint">
                {isEn
                  ? `Matched ${preview.summary.totalEntries} unique items (Secrets: ${preview.summary.secretHits}, PII: ${preview.summary.piiHits}, Custom: ${preview.summary.customHits}).`
                  : `共命中 ${preview.summary.totalEntries} 项敏感值（密钥 ${preview.summary.secretHits} · 个人隐私 ${preview.summary.piiHits} · 自定义 ${preview.summary.customHits}），原值仅驻内存。`}
              </p>
            </div>
          ) : null}
        </div>
      </SettingSection>
    </div>
  );
}
