/**
 * @fileoverview 设置页「两层式 AI 审批风险守卫（Auto-Review）」说明与离线底线试测卡片。
 *
 * 设计约束：
 * - 渲染层零 Node/Core 导入，内置与 `auto-review-floor.ts` 同构的纯前端底线试测器；
 * - 明确声明外部代理审批请求绝不跨信任域由本地守卫自动放行。
 */

import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { useSettingsStore } from '../../stores/index.js';
import { Badge, Segmented, SettingRow, SettingSection, Switch, TextField } from '../../ui/index.js';

type PreviewMode = 'attended' | 'unattended';
type PreviewVerdict = 'allow' | 'deny' | 'judge';

const PROTECTED_PATH_RE =
  /(?:^|[/\\])(?:\.git|\.env(?:\.[^/\\]+)?|\.envrc|\.kapibala|\.agents)(?:[/\\]|$)/i;
const PUBLISH_COMMAND_RE =
  /(?:^|\s)(?:npm|pnpm|yarn|cargo)\s+publish(?:\s|$)|(?:^|\s)gh\s+release\s+(?:create|delete|upload)(?:\s|$)/i;
const UNATTENDED_DESTRUCTIVE_RE =
  /(?:^|\s)git\s+(?:push|tag|reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D)(?:\s|$)|(?:^|\s)rm\s+-[a-z]*r[a-z]*f(?:\s|$)|(?:^|\s)rm\s+-[a-z]*f[a-z]*r(?:\s|$)/i;
const SHELL_META_RE = /[;&|`$<>()]/;
const SAFE_ROUTINE_RES: readonly RegExp[] = [
  /^(?:pnpm|npm)\s+(?:test|typecheck|lint|verify|check)(?:\s+[a-zA-Z0-9_.:/@=-]+)*$/,
  /^(?:vitest|jest|pytest)\s+run(?:\s+[a-zA-Z0-9_.:/@=-]+)*$/,
  /^(?:cargo|go)\s+test(?:\s+[a-zA-Z0-9_.:/@=-]+)*$/,
  /^git\s+(?:status|diff|log|rev-parse)(?:\s+[a-zA-Z0-9_.:/@=-]+)*$/,
];

/** 离线预览命令在 Layer 1 确定性安全底线的归类结果。 */
export function previewAutoReviewFloorCommand(
  rawCommand: string,
  runMode: PreviewMode,
): { readonly verdict: PreviewVerdict; readonly label: string; readonly reason: string } {
  const cmd = rawCommand.trim();
  if (!cmd) {
    return { verdict: 'judge', label: 'Layer 2', reason: '输入命令后可实时预览底线裁决归属' };
  }
  if (PROTECTED_PATH_RE.test(cmd)) {
    return {
      verdict: 'deny',
      label: 'Layer 1 硬拦截',
      reason: '命中受保护路径（.git / .env / .kapibala / .agents）',
    };
  }
  if (PUBLISH_COMMAND_RE.test(cmd)) {
    return { verdict: 'deny', label: 'Layer 1 硬拦截', reason: '发包或正式发布命令永不自动放行' };
  }
  if (runMode === 'unattended' && UNATTENDED_DESTRUCTIVE_RE.test(cmd)) {
    return {
      verdict: 'deny',
      label: 'Layer 1 硬拦截',
      reason: '无人值守模式下禁止自动推送、打标或破坏性清理',
    };
  }
  const normalized = cmd.replace(/\s+(?:2>&1|>\/dev\/null)\s*$/g, '').trim();
  if (!SHELL_META_RE.test(normalized) && SAFE_ROUTINE_RES.some((re) => re.test(normalized))) {
    return {
      verdict: 'allow',
      label: 'Layer 1 直接放行',
      reason: '命中已知只读/常规验证命令白名单',
    };
  }
  return {
    verdict: 'judge',
    label: '转交 Layer 2 副模型',
    reason: '灰区命令：脱敏后交独立只读副模型单次裁决，超时或异常 Fail-Closed 回落人工审批',
  };
}

/** 权限设置页内嵌的两层式 Auto-Review 守卫开关与离线底线试测区块。 */
export function AutoReviewSettingsCard(props?: { readonly initialEnabled?: boolean }) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const profiles = useSettingsStore((s) => s.profiles);
  const [enabled, setEnabled] = useState(Boolean(props?.initialEnabled));
  const [advisorModelId, setAdvisorModelId] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [sampleCommand, setSampleCommand] = useState('pnpm test');
  const [runMode, setRunMode] = useState<PreviewMode>('attended');

  useEffect(() => {
    if (props?.initialEnabled !== undefined) setEnabled(props.initialEnabled);
  }, [props?.initialEnabled]);

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.kapibala?.autoReview : undefined;
    if (!api) return;
    let alive = true;
    void api
      .getConfig()
      .then((cfg) => {
        if (!alive) return;
        setEnabled(cfg.enabled);
        setAdvisorModelId(cfg.advisorModelId ?? '');
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const persistConfig = (nextEnabled: boolean, nextAdvisor: string) => {
    const api = typeof window !== 'undefined' ? window.kapibala?.autoReview : undefined;
    if (!api) return;
    setSaving(true);
    void api
      .setConfig({
        enabled: nextEnabled,
        advisorModelId: nextAdvisor || null,
      })
      .catch(() => {
        setEnabled(enabled);
        setAdvisorModelId(advisorModelId);
      })
      .finally(() => setSaving(false));
  };

  const handleToggleEnabled = (next: boolean) => {
    setEnabled(next);
    persistConfig(next, advisorModelId);
  };

  const handleAdvisorChange = (nextAdvisor: string) => {
    setAdvisorModelId(nextAdvisor);
    persistConfig(enabled, nextAdvisor);
  };

  const preview = useMemo(
    () => previewAutoReviewFloorCommand(sampleCommand, runMode),
    [sampleCommand, runMode],
  );

  const badgeTone =
    preview.verdict === 'allow' ? 'success' : preview.verdict === 'deny' ? 'danger' : 'warning';

  return (
    <SettingSection
      title={isEn ? 'Auto-Review Guard (Two-Layer)' : '两层式 AI 审批风险守卫（Auto-Review）'}
      description={
        isEn
          ? 'Layer 1 deterministic floor + Layer 2 read-only advisor judge for native engine tool calls. External agents never cross trust boundaries.'
          : '仅作用于内置引擎：Layer 1 确定性底线处理安全放行与高危硬拦截，灰区脱敏交 Layer 2 只读副模型单次裁决；外部代理请求绝不跨信任域放行。'
      }
    >
      <SettingRow
        title={isEn ? 'Enable Auto-Review Guard' : '启用两层式 AI 审批风险守卫'}
        description={
          isEn
            ? 'Automatically evaluate native engine tool approvals with deterministic safety floor before prompting.'
            : '开启后，内置引擎工具审批前自动执行确定性安全底线与只读副模型裁决；异常或外部代理一律回落人工审批。'
        }
        control={
          <Switch
            aria-label={isEn ? 'Enable Auto-Review Guard' : '启用两层式 AI 审批风险守卫'}
            checked={enabled}
            disabled={saving}
            onCheckedChange={handleToggleEnabled}
          />
        }
      />
      <SettingRow
        title={isEn ? 'Layer 2 Read-Only Advisor Model' : 'Layer 2 只读副模型'}
        description={
          isEn
            ? 'Optional model for gray-zone commands. Leave empty to fall back to manual approval (Fail-Closed).'
            : '可选：灰区命令脱敏后交由该只读模型单次裁决；留空则严格 Fail-Closed 回落人工审批。'
        }
        control={
          <select
            aria-label={isEn ? 'Layer 2 Advisor Model' : 'Layer 2 只读副模型'}
            className="rounded border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2 py-1 text-xs text-[var(--text-primary)]"
            value={advisorModelId}
            disabled={saving}
            onChange={(e) => handleAdvisorChange(e.target.value)}
          >
            <option value="">
              {isEn ? 'None (Fail-Closed to human)' : '不配置（灰区回落人工审批）'}
            </option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name || p.id}
              </option>
            ))}
          </select>
        }
      />
      <SettingRow
        title={isEn ? 'Offline Floor Sandbox' : '离线底线试测沙盒'}
        description={preview.reason}
        control={
          <div className="flex flex-wrap items-center gap-2">
            <Segmented<PreviewMode>
              aria-label={isEn ? 'Run mode' : '值守模式'}
              value={runMode}
              options={[
                { value: 'attended', label: isEn ? 'Attended' : '值守' },
                { value: 'unattended', label: isEn ? 'Unattended' : '无人值守' },
              ]}
              onValueChange={setRunMode}
            />
            <Badge tone={badgeTone}>{preview.label}</Badge>
          </div>
        }
      />
      <div className="px-4 pb-3">
        <TextField
          aria-label={isEn ? 'Test command' : '试测命令'}
          value={sampleCommand}
          placeholder={
            isEn
              ? 'e.g. pnpm test, npm publish, git push'
              : '输入命令试测，如 pnpm test / npm publish / git push'
          }
          onChange={(e) => setSampleCommand(e.target.value)}
        />
      </div>
    </SettingSection>
  );
}
