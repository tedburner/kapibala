import type {
  ViewHookEntry,
  ViewHookEvent,
  ViewHooksSnapshot,
} from '@kiturone/kapibala-host/view-model';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n.js';
import {
  Badge,
  Button,
  EmptyState,
  MiddleTruncate,
  SettingRow,
  SettingSection,
  Switch,
} from '../../ui/index.js';
import { withSettingsWatchdog } from './settings-helpers.js';

const HOOK_EVENT_ORDER: readonly ViewHookEvent[] = [
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
];

/**
 * `HooksSection` 入参契约（019 §7.1）：
 * 在设置中心「资源管理」页展示全局与项目 `.kapibala/hooks.json` 声明式生命周期钩子、
 * 项目 SHA-256 待确认横幅及单条启停开关。
 */
export interface HooksSectionProps {
  readonly workspaceId?: string;
  readonly hostDown?: boolean;
  /** 可选受控初始快照，供无头 SSR 单测确定性渲染。 */
  readonly initialSnapshot?: ViewHooksSnapshot;
  readonly report?: (message: string) => void;
}

/**
 * 壳内设置中心「生命周期钩子（Hooks）」原生 UI 2.0 区块组件（严格遵循 `≤ 450` 行与 `--kpbl-*` 语义 Token 门禁）。
 */
export function HooksSection({
  workspaceId,
  hostDown = false,
  initialSnapshot,
  report,
}: HooksSectionProps) {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<ViewHooksSnapshot | undefined>(initialSnapshot);
  const [togglingId, setTogglingId] = useState<string>();
  const [approving, setApproving] = useState(false);
  const loadSeqRef = useRef(0);

  const loadHooks = useCallback(async () => {
    if (typeof window === 'undefined' || !window.kapibala?.hooks || hostDown) return;
    const seq = ++loadSeqRef.current;
    try {
      const next = await withSettingsWatchdog(
        window.kapibala.hooks.list(workspaceId ? { workspaceId } : {}),
        t('hooks.loadFailed'),
      );
      if (seq === loadSeqRef.current) setSnapshot(next);
    } catch (error) {
      if (seq === loadSeqRef.current) {
        report?.(error instanceof Error ? error.message : t('hooks.loadFailed'));
      }
    }
  }, [hostDown, report, t, workspaceId]);

  useEffect(() => {
    if (initialSnapshot) {
      setSnapshot(initialSnapshot);
      return;
    }
    void loadHooks();
  }, [initialSnapshot, loadHooks]);

  const groupedHooks = useMemo(() => {
    const all: ViewHookEntry[] = [
      ...(snapshot?.globalHooks ?? []),
      ...(snapshot?.projectHooks ?? []),
    ];
    return HOOK_EVENT_ORDER.map((event) => ({
      event,
      entries: all.filter((item) => item.event === event),
    })).filter((group) => group.entries.length > 0);
  }, [snapshot]);

  async function handleToggle(entry: ViewHookEntry, enabled: boolean): Promise<void> {
    if (togglingId || hostDown || typeof window === 'undefined' || !window.kapibala?.hooks) return;
    setTogglingId(`${entry.scope}:${entry.id}`);
    try {
      const next = await withSettingsWatchdog(
        window.kapibala.hooks.toggle({
          ...(workspaceId ? { workspaceId } : {}),
          hookId: entry.id,
          enabled,
          scope: entry.scope,
        }),
        t('hooks.toggleFailed'),
      );
      setSnapshot(next);
    } catch (error) {
      report?.(error instanceof Error ? error.message : t('hooks.toggleFailed'));
    } finally {
      setTogglingId(undefined);
    }
  }

  async function handleApproveProject(): Promise<void> {
    const sha256 = snapshot?.projectStatus.currentSha256;
    if (
      !workspaceId ||
      !sha256 ||
      approving ||
      hostDown ||
      typeof window === 'undefined' ||
      !window.kapibala?.hooks
    ) {
      return;
    }
    setApproving(true);
    try {
      const next = await withSettingsWatchdog(
        window.kapibala.hooks.approveProject({ workspaceId, sha256 }),
        t('hooks.approveFailed'),
      );
      setSnapshot(next);
    } catch (error) {
      report?.(error instanceof Error ? error.message : t('hooks.approveFailed'));
    } finally {
      setApproving(false);
    }
  }

  const projectStatus = snapshot?.projectStatus;
  const showPendingBanner = Boolean(projectStatus?.exists && projectStatus.pendingApproval);

  return (
    <SettingSection
      title={t('hooks.sectionTitle')}
      description={t('hooks.sectionDesc')}
      beforeRows={
        showPendingBanner && projectStatus ? (
          <section
            className="kpbl-settings-banner kpbl-settings-banner-stacked"
            data-tone="warning"
            aria-label={t('hooks.pendingRegionAria')}
          >
            <div className="kpbl-settings-banner-head">
              <div className="flex flex-col gap-1">
                <span className="text-sm font-medium">{t('hooks.pendingTitle')}</span>
                <span className="text-xs">
                  {projectStatus.trusted
                    ? t('hooks.pendingDesc', {
                        digest: projectStatus.currentSha256?.slice(0, 12) ?? '',
                        count: projectStatus.hooks.length,
                      })
                    : t('hooks.pendingUntrustedDesc')}
                </span>
              </div>
              <Button
                size="sm"
                variant="solid"
                disabled={!projectStatus.trusted || !workspaceId || hostDown || approving}
                loading={approving}
                onClick={() => void handleApproveProject()}
              >
                {approving ? t('hooks.approvingBtn') : t('hooks.approveBtn')}
              </Button>
            </div>
            {projectStatus.hooks.length > 0 ? (
              <div className="kpbl-settings-banner-pills">
                {projectStatus.hooks.slice(0, 8).map((hook) => (
                  <code key={hook.id} className="kpbl-banner-code-pill">
                    {`${hook.event}: ${hook.command}`}
                  </code>
                ))}
              </div>
            ) : null}
          </section>
        ) : null
      }
    >
      {groupedHooks.length === 0 ? (
        <EmptyState icon="code" title={t('hooks.emptyTitle')} description={t('hooks.emptyDesc')} />
      ) : (
        groupedHooks.map((group) => (
          <div key={group.event} className="flex flex-col gap-1">
            {group.entries.map((entry) => {
              const rowKey = `${entry.scope}:${entry.id}`;
              const isPending = entry.scope === 'project' && entry.enabled && !entry.active;
              const statusTone = !entry.enabled ? 'neutral' : isPending ? 'warning' : 'success';
              const statusLabel = !entry.enabled
                ? t('hooks.statusDisabled')
                : isPending
                  ? t('hooks.statusPending')
                  : t('hooks.statusActive');
              return (
                <SettingRow
                  key={rowKey}
                  title={
                    <span className="kpbl-row-title-line">
                      <span>{entry.id}</span>
                      <Badge tone="info">{entry.event}</Badge>
                      <Badge tone={statusTone}>{statusLabel}</Badge>
                    </span>
                  }
                  description={
                    <span className="kpbl-row-subline">
                      <span>
                        {entry.scope === 'project'
                          ? t('hooks.scopeProject')
                          : t('hooks.scopeGlobal')}
                      </span>
                      <span aria-hidden="true" className="kpbl-meta-sep">
                        ·
                      </span>
                      <MiddleTruncate text={entry.command} className="font-mono text-xs" />
                      {entry.matcher ? (
                        <>
                          <span aria-hidden="true" className="kpbl-meta-sep">
                            ·
                          </span>
                          <span className="font-mono text-xs">
                            {t('hooks.matcherPrefix', { matcher: entry.matcher })}
                          </span>
                        </>
                      ) : null}
                      <span aria-hidden="true" className="kpbl-meta-sep">
                        ·
                      </span>
                      <span className="kpbl-tabular text-xs">
                        {t('hooks.timeoutBadge', {
                          seconds: Math.max(1, Math.round(entry.timeoutMs / 1000)),
                        })}
                      </span>
                    </span>
                  }
                  control={
                    <Switch
                      aria-label={t('hooks.toggleAria', { id: entry.id })}
                      checked={entry.enabled}
                      disabled={hostDown || togglingId === rowKey}
                      onCheckedChange={(checked) => void handleToggle(entry, checked)}
                    />
                  }
                />
              );
            })}
          </div>
        ))
      )}
    </SettingSection>
  );
}
