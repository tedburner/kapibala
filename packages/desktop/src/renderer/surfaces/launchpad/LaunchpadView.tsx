import type { ReactNode } from 'react';
import { KapibalaHomeMascot } from '../../home-mascot.js';
import { useI18n } from '../../i18n.js';
import type { WorkspaceSpace } from '../../stores/index.js';
import { Button, Icon, Select, TextArea, TextField } from '../../ui/index.js';

/**
 * 新建会话首页的输入契约。生产入口复用会话输入坞；未注入时提供同样靠底部的轻量草稿入口。
 */
export interface LaunchpadViewProps {
  readonly spaces: readonly WorkspaceSpace[];
  readonly activeWorkspaceId?: string | null;
  readonly greeting?: string;
  readonly draft?: string;
  readonly missingApiKey?: boolean;
  readonly onOpenModelSettings?: () => void;
  readonly onOpenExistingProject?: () => void;
  readonly onOpenExternalHarnesses?: () => void;
  readonly worktreeEnabled?: boolean;
  readonly worktreeBranchDraft?: string;
  readonly composerSlot?: ReactNode;
  readonly onSelectWorkspace?: (workspaceId: string) => void;
  readonly onDraftChange?: (draft: string) => void;
  readonly onSubmitDraft?: (draft: string) => void;
  readonly onWorktreeEnabledChange?: (enabled: boolean) => void;
  readonly onWorktreeBranchChange?: (branch: string) => void;
}

/**
 * 新会话居中启动台（`LaunchpadView`）。
 */
export function LaunchpadView({
  spaces,
  activeWorkspaceId,
  greeting,
  draft = '',
  missingApiKey = false,
  onOpenModelSettings,
  onOpenExistingProject,
  onOpenExternalHarnesses,
  worktreeEnabled = false,
  worktreeBranchDraft = '',
  composerSlot,
  onSelectWorkspace,
  onDraftChange,
  onSubmitDraft,
  onWorktreeEnabledChange,
  onWorktreeBranchChange,
}: LaunchpadViewProps) {
  const { locale, t } = useI18n();
  const activeSpace = spaces.find((s) => s.id === activeWorkspaceId) ?? spaces[0];
  const showWorktreeToggle = Boolean(activeSpace && activeSpace.kind === 'project');
  const greetingParts = activeSpace
    ? t('launchpad.greetingWorkspace', { name: '\0' }).split('\0')
    : null;
  return (
    <section aria-label={t('launchpad.landmark')} className="kpbl-launchpad">
      <div className="kpbl-settings-titlebar kpbl-drag" aria-hidden="true" />
      <header className="kpbl-launchpad-hero">
        <KapibalaHomeMascot typing={Boolean(draft.trim())} />
        <h1 className="kpbl-launchpad-title">
          {greeting ? (
            greeting
          ) : activeSpace && greetingParts && greetingParts.length === 2 ? (
            <>
              {greetingParts[0] ? <span>{greetingParts[0]}</span> : null}
              <span className="kpbl-launchpad-space-chip">{activeSpace.name}</span>
              {greetingParts[1] ? <span>{greetingParts[1]}</span> : null}
            </>
          ) : (
            t('launchpad.greetingDefault')
          )}
        </h1>
        {missingApiKey && onOpenModelSettings ? (
          <output className="kpbl-launchpad-onboard">
            <Icon name="sliders" size={15} />
            <span>{t('launchpad.setupModelHint')}</span>
            <Button size="xs" variant="solid" onClick={onOpenModelSettings}>
              {t('launchpad.setupModelBtn')}
            </Button>
          </output>
        ) : null}
        {(missingApiKey || spaces.every((s) => s.kind === 'default')) &&
        (onOpenExistingProject || onOpenExternalHarnesses || onOpenModelSettings) ? (
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
            {onOpenExistingProject ? (
              <Button
                size="xs"
                variant="outline"
                leadingIcon="folder-plus"
                onClick={onOpenExistingProject}
              >
                {t('rail.addProjectAria')}
              </Button>
            ) : null}
            {onOpenExternalHarnesses ? (
              <Button
                size="xs"
                variant="outline"
                leadingIcon="plugs-connected"
                onClick={onOpenExternalHarnesses}
              >
                {locale === 'en' ? 'Connect Agent' : '连接外部代理'}
              </Button>
            ) : null}
            {onOpenModelSettings && !missingApiKey ? (
              <Button
                size="xs"
                variant="outline"
                leadingIcon="sliders"
                onClick={onOpenModelSettings}
              >
                {t('launchpad.setupModelBtn')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </header>

      <div className={composerSlot ? 'kpbl-launchpad-composer' : 'kpbl-launchpad-fallback'}>
        {!composerSlot ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {spaces.length > 0 ? (
              <Select
                size="sm"
                aria-label={
                  activeSpace
                    ? t('composer.spaceAria', { name: activeSpace.name })
                    : t('composer.selectSpace')
                }
                value={activeSpace?.id ?? ''}
                onValueChange={(id) => onSelectWorkspace?.(id)}
                options={spaces.map((space) => ({
                  value: space.id,
                  label: space.name,
                  description: space.trusted ? undefined : t('launchpad.needTrust'),
                }))}
              />
            ) : null}

            {showWorktreeToggle ? (
              <div className="inline-flex items-center gap-2">
                <Button
                  size="xs"
                  variant={worktreeEnabled ? 'solid' : 'outline'}
                  leadingIcon="git-branch"
                  aria-pressed={worktreeEnabled}
                  onClick={() => onWorktreeEnabledChange?.(!worktreeEnabled)}
                >
                  {t('composer.worktreeToggle')}
                </Button>
                {worktreeEnabled ? (
                  <TextField
                    mono
                    aria-label={t('composer.worktreeBranchAria')}
                    placeholder={t('composer.worktreeBranchPlaceholder')}
                    value={worktreeBranchDraft}
                    onValueChange={(val) => onWorktreeBranchChange?.(val)}
                  />
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {composerSlot ?? (
          <div className="kpbl-launchpad-composer-card">
            <TextArea
              autoGrow
              rows={3}
              aria-label={t('composer.sendAria')}
              placeholder={t('composer.placeholderNew')}
              value={draft}
              onValueChange={(val) => onDraftChange?.(val)}
            />
            <div className="flex items-center justify-end gap-2">
              <Button
                size="sm"
                variant="solid"
                trailingIcon="arrow-up"
                aria-label={t('composer.sendBtn')}
                disabled={!draft.trim()}
                onClick={() => {
                  if (draft.trim()) onSubmitDraft?.(draft);
                }}
              >
                {t('composer.sendBtn')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
