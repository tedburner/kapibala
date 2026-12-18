import type {
  ViewPermissionRiskClass,
  ViewPermissionRule,
  ViewPermissionRuleEffect,
  ViewPermissionRuleScope,
  ViewPermissionRulesSnapshot,
} from '@kiturone/kapibala-host/view-model';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n.js';
import {
  Badge,
  Button,
  EmptyState,
  IconButton,
  Segmented,
  Select,
  SettingRow,
  SettingSection,
  TextField,
} from '../../ui/index.js';
import { withSettingsWatchdog } from './settings-helpers.js';

type RuleFilterScope = 'all' | ViewPermissionRuleScope;

const ALL_RISK_CLASSES: readonly { value: ViewPermissionRiskClass; label: string }[] = [
  { value: 'read', label: '只读 (read)' },
  { value: 'workspace-write', label: '工作区写入 (workspace-write)' },
  { value: 'vcs-write', label: '版本库写入 (vcs-write)' },
  { value: 'network', label: '网络访问 (network)' },
  { value: 'destructive', label: '破坏性操作 (destructive)' },
  { value: 'escape', label: '越界访问 (escape)' },
];

const PROJECT_ALLOW_RISK_CLASSES: readonly { value: ViewPermissionRiskClass; label: string }[] = [
  { value: 'read', label: '只读 (read)' },
  { value: 'workspace-write', label: '工作区写入 (workspace-write)' },
];

const ACTION_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'run_command', label: '运行命令 (run_command)' },
  { value: 'write_file', label: '写入文件 (write_file)' },
  { value: 'edit_file', label: '编辑文件 (edit_file)' },
  { value: 'multi_edit', label: '批量编辑 (multi_edit)' },
  { value: 'apply_patch', label: '应用补丁 (apply_patch)' },
  { value: 'web_fetch', label: '访问网页 (web_fetch)' },
];

/**
 * `PermissionRulesSection` 入参契约（019 §0.2 & §6）：
 * 在 `PermissionsPage` 内提供三级权限规则（全局 / 当前项目 / 当前会话）检视、新增、删除与项目摘要确认横幅。
 */
export interface PermissionRulesSectionProps {
  readonly workspaceId?: string;
  /** 当前工作区是否已获信任；信任状态变更时触发规则快照重载以立即解锁项目规则审批按钮。 */
  readonly workspaceTrusted?: boolean;
  readonly sessionId?: string;
  readonly hostDown?: boolean;
  /** 可选受控初始快照，供纯函数 SSR 单测确定性渲染。 */
  readonly initialSnapshot?: ViewPermissionRulesSnapshot;
  readonly report?: (message: string) => void;
}

/**
 * 壳内设置页「权限规则与审批记忆」原生 UI 2.0 区块组件（严格遵循 `≤ 450` 行与 `--kpbl-*` 语义 Token 门禁）。
 */
export function PermissionRulesSection({
  workspaceId,
  workspaceTrusted,
  sessionId,
  hostDown = false,
  initialSnapshot,
  report,
}: PermissionRulesSectionProps) {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<ViewPermissionRulesSnapshot | undefined>(
    initialSnapshot,
  );
  const [filterScope, setFilterScope] = useState<RuleFilterScope>('all');
  const [busy, setBusy] = useState(false);
  const [removingId, setRemovingId] = useState<string>();
  const [approvingProject, setApprovingProject] = useState(false);
  const [formScope, setFormScope] = useState<ViewPermissionRuleScope>('global');
  const [formEffect, setFormEffect] = useState<ViewPermissionRuleEffect>('allow');
  const [formAction, setFormAction] = useState('run_command');
  const [formResource, setFormResource] = useState('');
  const [formMaxClass, setFormMaxClass] = useState<ViewPermissionRiskClass>('workspace-write');
  const [formError, setFormError] = useState('');
  const loadSeqRef = useRef(0);

  const loadRules = useCallback(async () => {
    if (typeof window === 'undefined' || !window.kapibala?.permissions || hostDown) return;
    void workspaceTrusted;
    const seq = ++loadSeqRef.current;
    try {
      const next = await withSettingsWatchdog(
        window.kapibala.permissions.list({
          ...(workspaceId ? { workspaceId } : {}),
          ...(sessionId ? { sessionId } : {}),
        }),
        t('permissions.rules.loadFailed'),
      );
      if (seq === loadSeqRef.current) setSnapshot(next);
    } catch (error) {
      if (seq === loadSeqRef.current) {
        report?.(error instanceof Error ? error.message : t('permissions.rules.loadFailed'));
      }
    }
  }, [hostDown, report, sessionId, t, workspaceId, workspaceTrusted]);

  useEffect(() => {
    if ((formScope === 'session' && !sessionId) || (formScope === 'project' && !workspaceId)) {
      setFormScope('global');
    }
  }, [formScope, sessionId, workspaceId]);

  useEffect(() => {
    if (initialSnapshot) {
      setSnapshot(initialSnapshot);
      return;
    }
    void loadRules();
  }, [initialSnapshot, loadRules]);

  const isProjectAllowCapped = formScope === 'project' && formEffect === 'allow';
  const riskOptions = isProjectAllowCapped ? PROJECT_ALLOW_RISK_CLASSES : ALL_RISK_CLASSES;

  useEffect(() => {
    if (isProjectAllowCapped && formMaxClass !== 'read' && formMaxClass !== 'workspace-write') {
      setFormMaxClass('workspace-write');
    }
  }, [formMaxClass, isProjectAllowCapped]);

  const allRules = useMemo<ViewPermissionRule[]>(() => {
    if (!snapshot) return [];
    return [...snapshot.globalRules, ...snapshot.projectRules, ...snapshot.sessionRules];
  }, [snapshot]);

  const filteredRules = useMemo(() => {
    if (filterScope === 'all') return allRules;
    return allRules.filter((rule) => rule.scope === filterScope);
  }, [allRules, filterScope]);

  async function handleAddRule(): Promise<void> {
    if (busy || hostDown || typeof window === 'undefined' || !window.kapibala?.permissions) return;
    const trimmedResource = formResource.trim();
    if (!trimmedResource) {
      setFormError(t('permissions.rules.resourceRequired'));
      return;
    }
    setBusy(true);
    setFormError('');
    try {
      const next = await withSettingsWatchdog(
        window.kapibala.permissions.upsert({
          ...(workspaceId ? { workspaceId } : {}),
          ...(sessionId ? { sessionId } : {}),
          scope: formScope,
          rule: {
            action: formAction,
            resource: trimmedResource,
            effect: formEffect,
            maxClass: formMaxClass,
          },
        }),
        t('permissions.rules.saveTimeout'),
      );
      setSnapshot(next);
      setFormResource('');
    } catch (error) {
      const msg = error instanceof Error ? error.message : t('permissions.rules.saveFailed');
      setFormError(msg);
      report?.(msg);
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveRule(rule: ViewPermissionRule): Promise<void> {
    if (removingId || hostDown || typeof window === 'undefined' || !window.kapibala?.permissions) {
      return;
    }
    setRemovingId(rule.id);
    setFormError('');
    try {
      const next = await withSettingsWatchdog(
        window.kapibala.permissions.remove({
          ...(workspaceId ? { workspaceId } : {}),
          ...(sessionId ? { sessionId } : {}),
          scope: rule.scope,
          ruleId: rule.id,
        }),
        t('permissions.rules.removeTimeout'),
      );
      setSnapshot(next);
    } catch (error) {
      report?.(error instanceof Error ? error.message : t('permissions.rules.removeFailed'));
    } finally {
      setRemovingId(undefined);
    }
  }

  async function handleApproveProject(): Promise<void> {
    const sha256 = snapshot?.projectStatus.currentSha256;
    if (
      !workspaceId ||
      !sha256 ||
      approvingProject ||
      hostDown ||
      typeof window === 'undefined' ||
      !window.kapibala?.permissions
    ) {
      return;
    }
    setApprovingProject(true);
    setFormError('');
    try {
      const next = await withSettingsWatchdog(
        window.kapibala.permissions.approveProject({
          workspaceId,
          ...(sessionId ? { sessionId } : {}),
          sha256,
        }),
        t('permissions.rules.approveTimeout'),
      );
      setSnapshot(next);
    } catch (error) {
      report?.(error instanceof Error ? error.message : t('permissions.rules.approveFailed'));
    } finally {
      setApprovingProject(false);
    }
  }

  const projectStatus = snapshot?.projectStatus;
  const showPendingBanner = Boolean(projectStatus?.exists && !projectStatus.approved);

  const scopeOptions: { value: ViewPermissionRuleScope; label: string }[] = [
    { value: 'global', label: t('permissions.rules.filterGlobal') },
    ...(workspaceId
      ? [{ value: 'project' as const, label: t('permissions.rules.filterProject') }]
      : []),
    ...(sessionId
      ? [{ value: 'session' as const, label: t('permissions.rules.filterSession') }]
      : []),
  ];

  const riskBadgeTone = (risk: ViewPermissionRiskClass) => {
    if (risk === 'destructive' || risk === 'escape' || risk === 'unknown') return 'danger';
    if (risk === 'network' || risk === 'vcs-write') return 'warning';
    return 'neutral';
  };

  return (
    <SettingSection
      title={t('permissions.rules.title')}
      description={t('permissions.rules.desc')}
      beforeRows={
        <>
          {showPendingBanner && projectStatus ? (
            <section
              className="kpbl-settings-banner kpbl-settings-banner-stacked"
              data-tone="warning"
              aria-label={t('permissions.rules.pendingTitle')}
            >
              <div className="kpbl-settings-banner-head">
                <div className="flex flex-col gap-1">
                  <span className="text-sm font-medium">{t('permissions.rules.pendingTitle')}</span>
                  <span className="text-xs">
                    {projectStatus.trusted
                      ? t('permissions.rules.pendingDesc', {
                          digest: projectStatus.currentSha256?.slice(0, 12) ?? '',
                          count: projectStatus.rules.length,
                        })
                      : t('permissions.rules.untrustedDesc')}
                  </span>
                  {projectStatus.strippedHighRiskCount > 0 ? (
                    <span className="text-xs">
                      {t('permissions.rules.strippedWarn', {
                        count: projectStatus.strippedHighRiskCount,
                      })}
                    </span>
                  ) : null}
                </div>
                <Button
                  size="sm"
                  variant="solid"
                  disabled={!projectStatus.trusted || hostDown || approvingProject}
                  loading={approvingProject}
                  onClick={() => void handleApproveProject()}
                >
                  {t('permissions.rules.approveProjectBtn')}
                </Button>
              </div>
              {projectStatus.rules.length > 0 ? (
                <div className="kpbl-settings-banner-pills">
                  {projectStatus.rules.slice(0, 8).map((r) => (
                    <code
                      key={r.id}
                      className="kpbl-banner-code-pill"
                      data-tone={r.effect === 'deny' ? 'danger' : undefined}
                    >
                      {`${r.effect.toUpperCase()} ${r.action} ${r.resource}`}
                    </code>
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}

          <div className="kpbl-rules-filter-bar">
            <Segmented<RuleFilterScope>
              aria-label={t('permissions.rules.scope')}
              value={filterScope}
              onValueChange={setFilterScope}
              options={[
                { value: 'all', label: `${t('permissions.rules.filterAll')} (${allRules.length})` },
                {
                  value: 'global',
                  label: `${t('permissions.rules.filterGlobal')} (${snapshot?.globalRules.length ?? 0})`,
                },
                {
                  value: 'project',
                  label: `${t('permissions.rules.filterProject')} (${snapshot?.projectRules.length ?? 0})`,
                },
                {
                  value: 'session',
                  label: `${t('permissions.rules.filterSession')} (${snapshot?.sessionRules.length ?? 0})`,
                },
              ]}
            />
          </div>
        </>
      }
    >
      {filteredRules.length === 0 ? (
        <EmptyState
          icon="shield-check"
          title={t('permissions.rules.empty')}
          description={t('permissions.rules.projectCapHint')}
        />
      ) : (
        filteredRules.map((rule) => (
          <SettingRow
            key={`${rule.scope}:${rule.id}`}
            title={
              <span className="kpbl-row-title-line">
                <Badge tone={rule.effect === 'deny' ? 'danger' : 'success'}>
                  {rule.effect === 'deny'
                    ? t('permissions.rules.effect.deny')
                    : t('permissions.rules.effect.allow')}
                </Badge>
                <span className="font-medium">{rule.action}</span>
                <code className="kpbl-mono-inline">{rule.resource}</code>
              </span>
            }
            description={
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <Badge tone="neutral">{t(`permissions.rules.scope.${rule.scope}`)}</Badge>
                <Badge tone={riskBadgeTone(rule.maxClass)}>{`max: ${rule.maxClass}`}</Badge>
              </span>
            }
            control={
              <IconButton
                icon="trash"
                size="sm"
                variant="ghost"
                aria-label={t('permissions.rules.deleteAria', {
                  action: rule.action,
                  resource: rule.resource,
                })}
                disabled={hostDown || Boolean(removingId)}
                onClick={() => void handleRemoveRule(rule)}
              />
            }
          />
        ))
      )}

      <div className="kpbl-rules-add-panel">
        <div className="text-xs font-medium" style={{ color: 'var(--kpbl-ink-strong)' }}>
          {t('permissions.rules.addHeading')}
        </div>
        <div className="kpbl-rules-add-row">
          <Select<ViewPermissionRuleScope>
            aria-label={t('permissions.rules.scope')}
            value={formScope}
            onValueChange={setFormScope}
            options={scopeOptions}
          />
          <Select<ViewPermissionRuleEffect>
            aria-label={t('permissions.rules.effect')}
            value={formEffect}
            onValueChange={setFormEffect}
            options={[
              { value: 'allow', label: t('permissions.rules.effect.allow') },
              { value: 'deny', label: t('permissions.rules.effect.deny') },
            ]}
          />
          <Select<string>
            aria-label={t('permissions.rules.action')}
            value={formAction}
            onValueChange={(nextAction) => {
              setFormAction(nextAction);
              if (nextAction === 'web_fetch' && !isProjectAllowCapped) setFormMaxClass('network');
            }}
            options={ACTION_OPTIONS}
          />
          <Select<ViewPermissionRiskClass>
            aria-label={t('permissions.rules.maxClass')}
            value={formMaxClass}
            onValueChange={setFormMaxClass}
            options={riskOptions}
          />
        </div>
        <div className="kpbl-rules-add-submit-row">
          <TextField
            containerClassName="kpbl-rules-resource-field"
            aria-label={t('permissions.rules.resource')}
            placeholder={t('permissions.rules.resourcePlaceholder')}
            maxLength={512}
            value={formResource}
            onChange={(e) => setFormResource(e.target.value)}
          />
          <Button
            size="md"
            variant="solid"
            disabled={busy || hostDown}
            loading={busy}
            onClick={() => void handleAddRule()}
          >
            {t('permissions.rules.addBtn')}
          </Button>
        </div>
        {isProjectAllowCapped ? (
          <span className="text-xs" style={{ color: 'var(--kpbl-ink-subtle)' }}>
            {t('permissions.rules.projectCapHint')}
          </span>
        ) : null}
        {formError ? (
          <div role="alert" className="text-xs" style={{ color: 'var(--kpbl-status-danger)' }}>
            {formError}
          </div>
        ) : null}
      </div>
    </SettingSection>
  );
}
