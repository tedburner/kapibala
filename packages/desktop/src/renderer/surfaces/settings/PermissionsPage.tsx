import { type KeyboardEvent, useRef, useState } from 'react';
import type { Workspace } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import { useWorkspaceStore } from '../../stores/index.js';
import {
  Badge,
  Button,
  MiddleTruncate,
  SettingRow,
  SettingSection,
  StatusDot,
} from '../../ui/index.js';
import { FullAccessConfirmDialog, WorkspaceTrustDialog } from '../dialogs/index.js';
import { AutoReviewSettingsCard } from './AutoReviewSettingsCard.js';
import { PermissionRulesSection } from './PermissionRulesSection.js';
import { type SettingsCatalog, withSettingsWatchdog } from './settings-helpers.js';

const DEFAULT_MODES = [
  { mode: 'Plan', labelKey: 'perm.mode.Plan.label', hintKey: 'perm.mode.Plan.hint' },
  { mode: 'Approval', labelKey: 'perm.mode.Approval.label', hintKey: 'perm.mode.Approval.hint' },
  { mode: 'Auto', labelKey: 'perm.mode.Auto.label', hintKey: 'perm.mode.Auto.hint' },
] as const;

const PROTECTED_BOUNDARIES = [
  {
    pattern: '.git',
    titleKey: 'perm.boundary.git.title',
    descKey: 'perm.boundary.git.desc',
    badgeKey: 'perm.badge.writeProtected',
  },
  {
    pattern: '.env* / .envrc',
    titleKey: 'perm.boundary.env.title',
    descKey: 'perm.boundary.env.desc',
    badgeKey: 'perm.badge.writeProtected',
  },
  {
    pattern: '.kapibala/**',
    titleKey: 'perm.boundary.kapibala.title',
    descKey: 'perm.boundary.kapibala.desc',
    badgeKey: 'perm.badge.hostExclusive',
  },
  {
    pattern: '.agents/**',
    titleKey: 'perm.boundary.agents.title',
    descKey: 'perm.boundary.agents.desc',
    badgeKey: 'perm.badge.writeProtected',
  },
] as const;

/**
 * `PermissionsPage` 入参契约（017 §6.7 & §7）：
 * 管理新建会话默认审批档位、当前会话「启用完全访问？」二次确认、登记工作区信任列表与受保护路径边界说明。
 */
export interface PermissionsPageProps {
  readonly catalog?: SettingsCatalog;
  readonly spaces?: readonly Workspace[];
  readonly workspaceId?: string;
  readonly activeSessionScope?: { readonly workspaceId: string; readonly sessionId: string };
  readonly currentSessionMode?: 'Approval' | 'Plan' | 'Auto' | 'FullAccess';
  readonly hostDown?: boolean;
  readonly reload?: () => Promise<void>;
  readonly onSpacesChanged?: (updated?: Workspace) => Promise<void> | void;
  readonly onEnableFullAccess?: () => Promise<void>;
  readonly report?: (message: string) => void;
}

/**
 * 壳内设置中心「权限审批」页面。
 */
export function PermissionsPage({
  catalog,
  spaces: propSpaces,
  workspaceId,
  activeSessionScope,
  currentSessionMode,
  hostDown = false,
  reload,
  onSpacesChanged,
  onEnableFullAccess,
  report,
}: PermissionsPageProps) {
  const { t } = useI18n();
  const storeSpaces = useWorkspaceStore((s) => s.spaces);
  const resolvedSpaces: readonly Workspace[] = propSpaces ?? storeSpaces;
  const [savingMode, setSavingMode] = useState(false);
  const [trustBusyId, setTrustBusyId] = useState<string>();
  const [pendingTrustSpace, setPendingTrustSpace] = useState<Workspace>();
  const [trustError, setTrustError] = useState('');
  const [fullAccessDialogOpen, setFullAccessDialogOpen] = useState(false);
  const [fullAccessBusy, setFullAccessBusy] = useState(false);
  const [fullAccessError, setFullAccessError] = useState('');
  const [notice, setNotice] = useState('');
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const activeDefaultMode = catalog?.permissionMode ?? 'Approval';
  const activeRulesWorkspaceId = activeSessionScope?.workspaceId ?? workspaceId;
  const activeWorkspaceTrusted = activeRulesWorkspaceId
    ? resolvedSpaces.find((space) => space.id === activeRulesWorkspaceId)?.trusted
    : undefined;

  async function selectDefaultMode(mode: 'Plan' | 'Approval' | 'Auto'): Promise<void> {
    if (savingMode || hostDown || typeof window === 'undefined' || !window.kapibala) return;
    setSavingMode(true);
    setNotice('');
    try {
      await withSettingsWatchdog(
        window.kapibala.settings.setPermissionMode(mode),
        t('perm.modeSaveTimeout'),
      );
      await reload?.();
      setNotice(t('perm.modeSaved'));
    } catch (error) {
      report?.(error instanceof Error ? error.message : t('perm.modeSaveFailed'));
    } finally {
      setSavingMode(false);
    }
  }

  async function confirmEnableFullAccess(): Promise<void> {
    setFullAccessBusy(true);
    setFullAccessError('');
    setNotice('');
    try {
      if (onEnableFullAccess) {
        await onEnableFullAccess();
      } else if (activeSessionScope && typeof window !== 'undefined' && window.kapibala) {
        await withSettingsWatchdog(
          window.kapibala.session.configure({
            ...activeSessionScope,
            mode: 'FullAccess',
            confirmFullAccess: true,
          }),
          t('perm.fullAccessTimeout'),
        );
      }
      setFullAccessDialogOpen(false);
      setNotice(t('perm.fullAccessSaved'));
    } catch (error) {
      const msg = error instanceof Error ? error.message : t('perm.fullAccessFailed');
      setFullAccessError(msg);
      report?.(msg);
    } finally {
      setFullAccessBusy(false);
    }
  }

  async function updateWorkspaceTrust(space: Workspace, accept: boolean): Promise<void> {
    if (typeof window === 'undefined' || !window.kapibala || hostDown) return;
    setTrustBusyId(space.id);
    setTrustError('');
    setNotice('');
    try {
      const updated = await withSettingsWatchdog(
        window.kapibala.workspace.confirmTrust({
          workspaceId: space.id,
          trustToken: space.trustToken,
          accept,
        }),
        t('perm.trustTimeout'),
      );
      setPendingTrustSpace(undefined);
      await onSpacesChanged?.(updated);
      setNotice(
        accept
          ? t('perm.trustAccepted', { name: space.name })
          : t('perm.trustRevoked', { name: space.name }),
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : t('perm.trustFailed');
      setTrustError(msg);
      report?.(msg);
    } finally {
      setTrustBusyId(undefined);
    }
  }

  return (
    <div className="kpbl-settings-stack">
      {notice ? (
        <output className="kpbl-settings-banner" data-tone="success">
          <span>{notice}</span>
        </output>
      ) : null}

      <SettingSection title={t('perm.defaultModeTitle')} description={t('perm.defaultModeDesc')}>
        <div
          role="radiogroup"
          aria-label={t('perm.defaultModeTitle')}
          className="kpbl-perm-radio-group"
          onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
            if (savingMode || hostDown) return;
            const currentIdx = Math.max(
              0,
              DEFAULT_MODES.findIndex((m) => m.mode === activeDefaultMode),
            );
            let nextIdx = -1;
            if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
              nextIdx = (currentIdx + 1) % DEFAULT_MODES.length;
            } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
              nextIdx = (currentIdx - 1 + DEFAULT_MODES.length) % DEFAULT_MODES.length;
            } else if (event.key === 'Home') {
              nextIdx = 0;
            } else if (event.key === 'End') {
              nextIdx = DEFAULT_MODES.length - 1;
            }
            if (nextIdx >= 0) {
              event.preventDefault();
              const target = DEFAULT_MODES[nextIdx];
              radioRefs.current[nextIdx]?.focus();
              if (target && target.mode !== activeDefaultMode) {
                void selectDefaultMode(target.mode);
              }
            }
          }}
        >
          {DEFAULT_MODES.map((option, idx) => {
            const isCurrent = activeDefaultMode === option.mode;
            return (
              <button
                key={option.mode}
                ref={(node) => {
                  radioRefs.current[idx] = node;
                }}
                type="button"
                // biome-ignore lint/a11y/useSemanticElements: 单选卡行需完整承载标题、说明与当前徽章，采用 WAI-ARIA radio 模式。
                role="radio"
                aria-checked={isCurrent}
                aria-label={t(option.labelKey)}
                tabIndex={isCurrent ? 0 : -1}
                data-selected={isCurrent ? 'true' : undefined}
                disabled={savingMode || hostDown}
                className="kpbl-perm-radio-row"
                onClick={() => {
                  if (!isCurrent) void selectDefaultMode(option.mode);
                }}
              >
                <span className="kpbl-perm-radio-indicator" aria-hidden="true" />
                <span className="kpbl-perm-radio-copy">
                  <span className="kpbl-row-title-line">
                    <span className="kpbl-setting-row-title">{t(option.labelKey)}</span>
                    {isCurrent ? <Badge tone="info">{t('perm.currentDefault')}</Badge> : null}
                  </span>
                  <span className="kpbl-setting-row-desc">{t(option.hintKey)}</span>
                </span>
              </button>
            );
          })}
        </div>
      </SettingSection>

      <SettingSection
        title={t('perm.sessionOverrideTitle')}
        description={t('perm.sessionOverrideDesc')}
      >
        <SettingRow
          title={
            <span className="kpbl-row-title-line">
              <span>{t('perm.fullAccessTitle')}</span>
              {currentSessionMode === 'FullAccess' ? (
                <Badge tone="danger">{t('perm.fullAccessActiveBadge')}</Badge>
              ) : null}
            </span>
          }
          description={t('perm.fullAccessDesc')}
          control={
            <Button
              variant="danger"
              size="sm"
              disabled={
                hostDown ||
                currentSessionMode === 'FullAccess' ||
                (!activeSessionScope && !onEnableFullAccess)
              }
              onClick={() => setFullAccessDialogOpen(true)}
            >
              {currentSessionMode === 'FullAccess'
                ? t('perm.fullAccessEnabled')
                : t('perm.fullAccessEnable')}
            </Button>
          }
        />
      </SettingSection>

      <PermissionRulesSection
        workspaceId={activeRulesWorkspaceId}
        workspaceTrusted={activeWorkspaceTrusted}
        sessionId={activeSessionScope?.sessionId}
        hostDown={hostDown}
        report={report}
      />

      <AutoReviewSettingsCard />

      <SettingSection
        title={t('perm.workspaceTrustTitle')}
        description={t('perm.workspaceTrustDesc')}
      >
        {resolvedSpaces.length === 0 ? (
          <SettingRow
            title={t('perm.workspaceTrustEmptyTitle')}
            description={t('perm.workspaceTrustEmptyDesc')}
          />
        ) : (
          resolvedSpaces.map((space) => (
            <SettingRow
              key={space.id}
              title={
                <span className="kpbl-row-title-line">
                  <span>{space.name}</span>
                  {space.kind === 'default' ? (
                    <Badge tone="success">{t('perm.builtinSpaceBadge')}</Badge>
                  ) : (
                    <StatusDot
                      status={space.trusted ? 'success' : 'warning'}
                      label={space.trusted ? t('perm.trusted') : t('perm.untrusted')}
                      showLabel
                    />
                  )}
                </span>
              }
              description={<MiddleTruncate mono maxChars={62} text={space.root} />}
              control={
                space.kind === 'project' ? (
                  space.trusted ? (
                    <Button
                      variant="outline"
                      size="xs"
                      aria-label={t('perm.revokeTrustAria', { name: space.name })}
                      loading={trustBusyId === space.id}
                      disabled={hostDown}
                      onClick={() => void updateWorkspaceTrust(space, false)}
                    >
                      {t('perm.revokeTrustBtn')}
                    </Button>
                  ) : (
                    <Button
                      variant="outline"
                      size="xs"
                      aria-label={t('perm.grantTrustAria', { name: space.name })}
                      loading={trustBusyId === space.id}
                      disabled={hostDown}
                      onClick={() => {
                        setTrustError('');
                        setPendingTrustSpace(space);
                      }}
                    >
                      {t('perm.grantTrustBtn')}
                    </Button>
                  )
                ) : undefined
              }
            />
          ))
        )}
      </SettingSection>

      <SettingSection title={t('perm.protectedTitle')} description={t('perm.protectedDesc')}>
        {PROTECTED_BOUNDARIES.map((rule) => (
          <SettingRow
            key={rule.pattern}
            title={
              <span className="kpbl-row-title-line">
                <code className="kpbl-mono-inline">{rule.pattern}</code>
                <span>{t(rule.titleKey)}</span>
              </span>
            }
            description={t(rule.descKey)}
            control={<Badge tone="warning">{t(rule.badgeKey)}</Badge>}
          />
        ))}
      </SettingSection>

      <FullAccessConfirmDialog
        open={fullAccessDialogOpen}
        onOpenChange={(next) => {
          setFullAccessDialogOpen(next);
          if (!next) setFullAccessError('');
        }}
        busy={fullAccessBusy}
        error={fullAccessError || undefined}
        onConfirm={() => void confirmEnableFullAccess()}
      />

      <WorkspaceTrustDialog
        open={Boolean(pendingTrustSpace)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPendingTrustSpace(undefined);
        }}
        rootPath={pendingTrustSpace?.root}
        busy={Boolean(pendingTrustSpace && trustBusyId === pendingTrustSpace.id)}
        error={trustError || undefined}
        confirmLabel={t('perm.trustConfirmLabel')}
        busyLabel={t('perm.trustBusyLabel')}
        closeLabel={t('perm.trustCloseLabel')}
        onCancel={() => setPendingTrustSpace(undefined)}
        onConfirm={() => {
          if (pendingTrustSpace) void updateWorkspaceTrust(pendingTrustSpace, true);
        }}
      />
    </div>
  );
}
