import type { DesktopQuotaResult } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import {
  type ComposerPermissionMode,
  buildOmniBarMenus,
  modeDisplayName,
} from '../../mode-labels.js';
import { type WorkspaceSpace, useSessionStore } from '../../stores/index.js';
import {
  ActionMenu,
  type ActionMenuEntry,
  Badge,
  Button,
  Icon,
  IconButton,
  type IconName,
} from '../../ui/index.js';
import { AttachImageButton } from './ComposerAttachments.js';
import { ModelHarnessPicker, type ModelHarnessPickerProps } from './ModelHarnessPicker.js';
import { QuotaPopover } from './QuotaPopover.js';
import { WorktreePopover } from './WorktreePopover.js';

function BarMenu(p: {
  readonly label: string;
  readonly aria: string;
  readonly text: string;
  readonly icon: IconName;
  readonly disabled: boolean;
  readonly items: readonly ActionMenuEntry[];
}) {
  return (
    <ActionMenu
      label={p.label}
      placement="top-start"
      items={p.items}
      renderTrigger={(mp) => (
        <Button
          size="sm"
          variant="ghost"
          leadingIcon={p.icon}
          trailingIcon="caret-down"
          disabled={p.disabled}
          aria-label={p.aria}
          aria-haspopup={mp['aria-haspopup']}
          aria-expanded={mp['aria-expanded']}
          onClick={mp.toggle}
        >
          <span className="max-w-28 truncate">{p.text}</span>
        </Button>
      )}
    />
  );
}

/** 输入底栏分支与工作树透传属性。 */
export interface OmniComposerBranchProps {
  readonly currentBranch?: string;
  readonly branches?: readonly string[];
  readonly activeWorktreeBranch?: string;
  readonly onCheckoutBranch?: (branch: string, create?: boolean) => Promise<boolean>;
}

/** `OmniComposerBar` 入参契约：封装输入卡底栏空间菜单、模型/代理选择、模式、工作树与选图/发送按钮。 */
export interface OmniComposerBarProps
  extends Partial<Omit<ModelHarnessPickerProps, 'contextMode' | 'disabled'>>,
    OmniComposerBranchProps {
  readonly spaces: readonly WorkspaceSpace[];
  readonly activeSpace?: WorkspaceSpace;
  readonly isOpenedSession: boolean;
  readonly busy: boolean;
  readonly isRunning: boolean;
  readonly isCancelling?: boolean;
  readonly untrustedBlocked: boolean;
  readonly canSubmit: boolean;
  readonly permissionMode: ComposerPermissionMode;
  readonly canSwitchPermissionMode?: boolean;
  readonly wtEnabled: boolean;
  readonly wtBranch: string;
  readonly onSelectWorkspace?: (space: WorkspaceSpace) => void;
  readonly onCreateProject?: () => void;
  readonly onSelectPermissionMode?: (mode: ComposerPermissionMode) => void;
  readonly onToggleWorktree: () => void;
  readonly onWorktreeBranchChange: (branch: string) => void;
  readonly onFilesSelected: (files: readonly File[]) => void;
  readonly onCancel?: () => void;
  readonly onSubmit: () => void;
  readonly sessionKey?: string | null;
  readonly workspaceId?: string | null;
  /** 仅接受工作区及已配置代理标识，查询参数由宿主适配器决定。 */
  readonly queryQuota?: (input: {
    workspaceId: string;
    harnessId: string;
  }) => Promise<DesktopQuotaResult>;
}

/** 输入主卡底部控制工具栏（拆分为独立模块以保障 `OmniComposer.tsx` 严守单文件行数上限）。 */
export function OmniComposerBar(props: OmniComposerBarProps) {
  const { locale, t } = useI18n();
  const {
    spaces,
    activeSpace,
    isOpenedSession,
    busy,
    isRunning,
    untrustedBlocked,
    canSubmit,
    permissionMode,
    wtEnabled,
    wtBranch,
    models = [],
  } = props;
  const { spaceItems, modeItems } = buildOmniBarMenus(
    spaces,
    props.onSelectWorkspace,
    props.onCreateProject,
    props.onSelectPermissionMode,
    locale,
    { workspaceId: activeSpace?.id, permissionMode },
  );
  const wtBaseRef = useSessionStore((s) => s.worktreeBaseRef);
  const setWtBaseRef = useSessionStore((s) => s.setWorktreeBaseRef);
  const isGitProject = Boolean(activeSpace?.kind === 'project' && activeSpace.gitCapable !== false);
  const boundWorktreeBranch = isOpenedSession ? props.activeWorktreeBranch : undefined;
  const showBranchPopover = isGitProject && !boundWorktreeBranch;
  const currentModeName = modeDisplayName(permissionMode, locale);
  const spaceText = activeSpace?.name ?? t('composer.selectSpace');
  const spaceAria = activeSpace ? t('composer.spaceAria', { name: activeSpace.name }) : spaceText;
  const { workspaceId, queryQuota, selectedHarness } = props;
  const quotaHarness = props.harnesses?.find(
    (harness) => harness.id === selectedHarness?.id && harness.quotaSupported,
  );
  const defaultQuotaModel = quotaHarness?.cachedConfigOptions?.find(
    (option) => option.category === 'model',
  )?.currentValue;

  return (
    <div className="kpbl-omni-toolbar">
      <div className="kpbl-omni-controls">
        <span
          className="kpbl-tip"
          data-tooltip={t('rail.localHostTooltip')}
          data-tip-side="top"
          data-tip-align="start"
        >
          <Badge tone="neutral">
            <Icon name="desktop" size={12} />
            <span>{t('rail.localHost')}</span>
          </Badge>
        </span>
        {!isOpenedSession && spaceItems.length > 0 ? (
          <BarMenu
            label={t('composer.spaceMenuLabel')}
            aria={spaceAria}
            text={spaceText}
            icon="folder"
            disabled={busy}
            items={spaceItems}
          />
        ) : null}
        {showBranchPopover ? (
          <WorktreePopover
            enabled={!isOpenedSession && wtEnabled}
            allowWorktreeToggle={!isOpenedSession}
            branch={wtBranch}
            baseRef={wtBaseRef}
            currentBranch={props.currentBranch}
            branches={props.branches}
            workspaceName={activeSpace?.name}
            disabled={busy || isRunning}
            onToggle={props.onToggleWorktree}
            onBranchChange={props.onWorktreeBranchChange}
            onBaseRefChange={setWtBaseRef}
            onCheckoutBranch={props.onCheckoutBranch}
          />
        ) : boundWorktreeBranch ? (
          <span
            className="kpbl-branch-pill"
            aria-label={t('composer.branchBadgeAria', { branch: boundWorktreeBranch })}
            title={boundWorktreeBranch}
          >
            <Icon name="git-branch" size={13} />
            <span className="max-w-28 truncate">{boundWorktreeBranch}</span>
          </span>
        ) : null}
        <ModelHarnessPicker
          {...props}
          models={models}
          role={isOpenedSession ? (props.role ?? 'default') : undefined}
          contextMode={isOpenedSession ? 'session' : 'new'}
          disabled={busy}
          onSelectModel={(id) => props.onSelectModel?.(id)}
          onSelectRole={isOpenedSession ? props.onSelectRole : undefined}
          onSelectHarness={(c) => props.onSelectHarness?.(c)}
        />
      </div>

      <div className="inline-flex shrink-0 items-center gap-1.5">
        {(props.canSwitchPermissionMode ?? true) ? (
          props.selectedHarness ? (
            <span
              className="kpbl-tip inline-flex"
              title={t('composer.modeExternalUnsupported')}
              data-tooltip={t('composer.modeExternalUnsupported')}
              data-tip-side="top"
              data-tip-align="end"
            >
              <BarMenu
                label={t('composer.modeMenuLabel')}
                aria={t('composer.modeAria', { mode: currentModeName })}
                text={currentModeName}
                icon={permissionMode === 'Approval' ? 'hand' : 'shield-check'}
                disabled={true}
                items={modeItems}
              />
            </span>
          ) : (
            <BarMenu
              label={t('composer.modeMenuLabel')}
              aria={t('composer.modeAria', { mode: currentModeName })}
              text={currentModeName}
              icon={permissionMode === 'Approval' ? 'hand' : 'shield-check'}
              disabled={busy || isRunning}
              items={modeItems}
            />
          )
        ) : null}
        {props.selectedHarness ? (
          <span
            className="kpbl-tip inline-flex"
            title={t('composer.attachImageExternalUnsupported')}
            data-tooltip={t('composer.attachImageExternalUnsupported')}
            data-tip-side="top"
            data-tip-align="end"
          >
            <AttachImageButton disabled={true} onFilesSelected={props.onFilesSelected} />
          </span>
        ) : (
          <AttachImageButton
            disabled={busy || untrustedBlocked}
            onFilesSelected={props.onFilesSelected}
          />
        )}
        {workspaceId && queryQuota && selectedHarness && quotaHarness ? (
          <QuotaPopover
            key={`${workspaceId}:${props.sessionKey ?? 'new'}:${selectedHarness.id}`}
            sourceLabel={selectedHarness.name}
            modelNames={[
              selectedHarness.modelId ?? defaultQuotaModel ?? '',
              selectedHarness.modelName ?? '',
            ]}
            query={() => queryQuota({ workspaceId, harnessId: selectedHarness.id })}
          />
        ) : null}
        {isRunning ? (
          <>
            {canSubmit ? (
              <IconButton
                size="sm"
                variant="outline"
                icon="arrow-up"
                aria-label={t('composer.queueSendBtn')}
                title=""
                data-tooltip={t('composer.queueSendBtn')}
                data-tip-side="top"
                className="kpbl-send-btn kpbl-tip"
                onClick={props.onSubmit}
              />
            ) : null}
            <Button
              size="sm"
              variant="outline"
              leadingIcon="stop"
              className="kpbl-stop-btn"
              aria-label={t('composer.stopBtn')}
              disabled={props.isCancelling}
              onClick={() => props.onCancel?.()}
            >
              {props.isCancelling ? t('composer.cancelling') : t('composer.stopBtn')}
            </Button>
          </>
        ) : (
          <IconButton
            size="sm"
            variant="solid"
            icon="arrow-up"
            aria-label={t('composer.sendBtn')}
            className="kpbl-send-btn"
            disabled={!canSubmit}
            onClick={props.onSubmit}
          />
        )}
      </div>
    </div>
  );
}
