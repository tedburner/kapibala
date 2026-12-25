import { useState } from 'react';
import { useI18n } from '../../i18n.js';
import type { ReferenceChip } from '../../stores/index.js';
import {
  ActionMenu,
  type ActionMenuEntry,
  AnchoredPopover,
  Badge,
  Button,
  Icon,
  IconButton,
  Segmented,
  Switch,
  TextField,
} from '../../ui/index.js';

/** `@Agent` 触发的结构化协作动作类型。 */
export type CollaborationActionKind = 'delegate_now' | 'review_after_turn' | 'review_and_fix';

/** 受限代码审查的显式范围枚举（027 §1.4）。 */
export type CollaborationReviewScope =
  | 'turn_delta'
  | 'uncommitted_changes'
  | 'commit'
  | 'reply_advisory';

/** 审查者候选项（展示 `restrictedReview` 能力矩阵及不可用原因）。 */
export interface CollaborationReviewerOption {
  readonly id: string;
  readonly name: string;
  readonly kind: 'native' | 'custom_agent' | 'external';
  readonly restrictedReview: boolean;
  readonly restrictedReviewReason?: string;
}

/** 输入坞暂存的结构化协作意图草稿（随发送载荷交由 Host 原子登记）。 */
export interface CollaborationIntentDraft {
  readonly action: CollaborationActionKind;
  readonly reviewerId: string;
  readonly reviewerName: string;
  readonly reviewerKind: 'native' | 'custom_agent' | 'external';
  readonly scope: CollaborationReviewScope;
  readonly commitSha?: string;
  readonly maxRounds: 1 | 2 | 3;
  readonly autoFix: boolean;
}

/** `CollaborationIntentBar` 入参契约。 */
export interface CollaborationIntentBarProps {
  readonly intent: CollaborationIntentDraft;
  readonly reviewers: readonly CollaborationReviewerOption[];
  /** 是否允许开启「自动回传修复」（外部代理如 `agy` 首版固定 `false`，仅人工回传）。 */
  readonly allowAutoFix?: boolean;
  /** 跨项目引用来源项目名清单（跨项目发往外部代理前显式披露）。 */
  readonly crossProjectSources?: readonly string[];
  readonly disabled?: boolean;
  readonly onChange: (next: CollaborationIntentDraft) => void;
  readonly onClear: () => void;
}

function scopeLabel(scope: CollaborationReviewScope, isEn: boolean, commitSha?: string): string {
  switch (scope) {
    case 'turn_delta':
      return isEn ? 'This turn' : '本轮改动';
    case 'uncommitted_changes':
      return isEn ? 'Uncommitted' : '未提交变更';
    case 'commit':
      return commitSha
        ? isEn
          ? `Commit ${commitSha.slice(0, 7)}`
          : `提交 ${commitSha.slice(0, 7)}`
        : isEn
          ? 'Commit'
          : '指定提交';
    case 'reply_advisory':
      return isEn ? 'Reply review' : '方案评审';
  }
}

/**
 * 格式化单行紧凑协作确认条摘要文案（防“千层饼”挤压对话可视区，027 §1.4）。
 */
export function formatCollaborationIntentSummary(
  intent: CollaborationIntentDraft,
  isEn: boolean,
): string {
  if (intent.action === 'delegate_now') {
    return isEn
      ? `Delegate immediately to ${intent.reviewerName}`
      : `立即委派给 ${intent.reviewerName}`;
  }
  const head = isEn
    ? `Review by ${intent.reviewerName} after turn`
    : `完成后由 ${intent.reviewerName} 审查`;
  const scope = scopeLabel(intent.scope, isEn, intent.commitSha);
  const rounds = isEn ? `Up to ${intent.maxRounds} rounds` : `最多 ${intent.maxRounds} 轮`;
  const mode = intent.autoFix
    ? isEn
      ? 'Auto-fix'
      : '自动回传'
    : isEn
      ? 'Manual handback'
      : '手动回传';
  return `${head} · ${scope} · ${rounds} · ${mode}`;
}

/**
 * 输入坞上方单行紧凑协作确认条（`CollaborationIntentBar`）：
 * 仅占单行高度，点击「调整 ▾」在浮层内编辑审查者、范围、轮数上限与自动回传开关。
 */
export function CollaborationIntentBar({
  intent,
  reviewers,
  allowAutoFix = false,
  crossProjectSources = [],
  disabled = false,
  onChange,
  onClear,
}: CollaborationIntentBarProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [popoverOpen, setPopoverOpen] = useState(false);

  const summary = formatCollaborationIntentSummary(intent, isEn);
  const isReviewMode = intent.action !== 'delegate_now';

  return (
    <section
      className="kpbl-collab-intent-bar"
      aria-label={isEn ? 'Collaboration intent' : '协作审查意图'}
    >
      <div className="kpbl-collab-intent-summary">
        <Icon name="shield-check" size={13} />
        <span className="truncate">{summary}</span>
        {crossProjectSources.length > 0 ? (
          <Badge tone="warning">
            {isEn
              ? `Cross-project: ${crossProjectSources.join(', ')}`
              : `跨项目：${crossProjectSources.join('、')}`}
          </Badge>
        ) : null}
      </div>

      <div className="kpbl-collab-intent-actions">
        <AnchoredPopover
          open={popoverOpen}
          onOpenChange={setPopoverOpen}
          placement="top-end"
          className="kpbl-collab-intent-popover"
          trigger={
            <Button
              size="xs"
              variant="ghost"
              trailingIcon="caret-down"
              disabled={disabled}
              aria-expanded={popoverOpen}
              onClick={() => setPopoverOpen((prev) => !prev)}
            >
              {isEn ? 'Adjust' : '调整'}
            </Button>
          }
        >
          <div className="flex flex-col gap-3 p-3">
            <div className="flex flex-col gap-1">
              <span className="kpbl-field-hint">{isEn ? 'Mode' : '协作方式'}</span>
              <Segmented
                aria-label={isEn ? 'Collaboration mode' : '协作方式'}
                value={intent.action}
                options={[
                  { value: 'review_after_turn', label: isEn ? 'Review' : '完成后审查' },
                  { value: 'review_and_fix', label: isEn ? 'Review & Fix' : '审查并修复' },
                  { value: 'delegate_now', label: isEn ? 'Delegate' : '立即委派' },
                ]}
                onValueChange={(action) =>
                  onChange({
                    ...intent,
                    action,
                    autoFix: action === 'review_and_fix' && allowAutoFix ? true : intent.autoFix,
                  })
                }
              />
            </div>

            <div className="flex flex-col gap-1">
              <span className="kpbl-field-hint">
                {isEn ? 'Target Agent' : '目标审查 / 委派 Agent'}
              </span>
              <div className="flex flex-col gap-1">
                {reviewers.map((rev) => {
                  const selected = rev.id === intent.reviewerId && rev.kind === intent.reviewerKind;
                  const reviewUnavailable = isReviewMode && !rev.restrictedReview;
                  return (
                    <button
                      key={`${rev.kind}:${rev.id}`}
                      type="button"
                      className="kpbl-option"
                      data-highlighted={selected ? 'true' : undefined}
                      disabled={reviewUnavailable}
                      title={reviewUnavailable ? rev.restrictedReviewReason : undefined}
                      onClick={() =>
                        onChange({
                          ...intent,
                          reviewerId: rev.id,
                          reviewerName: rev.name,
                          reviewerKind: rev.kind,
                        })
                      }
                    >
                      <span className="min-w-0 flex-1 truncate text-left text-xs font-medium">
                        {rev.name}
                      </span>
                      {reviewUnavailable ? (
                        <Badge tone="neutral">
                          {rev.restrictedReviewReason || (isEn ? 'Unavailable' : '不可自动审查')}
                        </Badge>
                      ) : rev.restrictedReview ? (
                        <Badge tone="success">{isEn ? 'Isolated' : '受限审查'}</Badge>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>

            {isReviewMode ? (
              <>
                <div className="flex flex-col gap-1">
                  <span className="kpbl-field-hint">{isEn ? 'Review Scope' : '审查范围'}</span>
                  <Segmented
                    aria-label={isEn ? 'Review scope' : '审查范围'}
                    value={intent.scope}
                    options={[
                      { value: 'turn_delta', label: isEn ? 'Turn' : '本轮' },
                      { value: 'uncommitted_changes', label: isEn ? 'Dirty' : '未提交' },
                      { value: 'commit', label: isEn ? 'Commit' : '提交' },
                      { value: 'reply_advisory', label: isEn ? 'Reply' : '方案' },
                    ]}
                    onValueChange={(scope) => onChange({ ...intent, scope })}
                  />
                  {intent.scope === 'commit' ? (
                    <TextField
                      mono
                      aria-label={isEn ? 'Commit SHA' : '提交哈希'}
                      placeholder={isEn ? 'Enter commit SHA...' : '输入提交 SHA（如 HEAD~1）'}
                      value={intent.commitSha ?? ''}
                      onValueChange={(commitSha) => onChange({ ...intent, commitSha })}
                    />
                  ) : null}
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="kpbl-field-hint">{isEn ? 'Max Rounds' : '最多轮数'}</span>
                  <Segmented
                    aria-label={isEn ? 'Max review rounds' : '最多审查轮数'}
                    value={String(intent.maxRounds)}
                    options={[
                      { value: '1', label: '1' },
                      { value: '2', label: '2' },
                      { value: '3', label: '3' },
                    ]}
                    onValueChange={(v) =>
                      onChange({ ...intent, maxRounds: Number(v) as 1 | 2 | 3 })
                    }
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="kpbl-field-hint">
                    {allowAutoFix
                      ? isEn
                        ? 'Auto-dispatch fix'
                        : '自动回传修复'
                      : isEn
                        ? 'Auto-fix (manual only for this agent)'
                        : '自动回传（当前代理仅支持手动回传）'}
                  </span>
                  <Switch
                    aria-label={isEn ? 'Auto-dispatch fix' : '自动回传修复'}
                    checked={allowAutoFix ? intent.autoFix : false}
                    disabled={!allowAutoFix}
                    onCheckedChange={(checked) => onChange({ ...intent, autoFix: checked })}
                  />
                </div>
              </>
            ) : null}
          </div>
        </AnchoredPopover>
        <IconButton
          size="xs"
          icon="x"
          disabled={disabled}
          aria-label={isEn ? 'Clear collaboration intent' : '取消协作意图'}
          onClick={onClear}
        />
      </div>
    </section>
  );
}

/** 输入坞顶部 `@文件` / `@会话` 统一引用胶囊托盘（支持点击/右键打开菜单与一键移除）。 */
export function ComposerReferenceChipsTray(props: {
  readonly chips: readonly ReferenceChip[];
  readonly buildMenuItems: (chip: ReferenceChip) => readonly ActionMenuEntry[];
  readonly onRemoveChip: (chipId: string) => void;
}) {
  const { t } = useI18n();
  if (props.chips.length === 0) return null;
  return (
    <div className="kpbl-omni-chips" aria-label={t('composer.attachedRefsAria')}>
      {props.chips.map((chip) => (
        <span key={chip.id} className="kpbl-ref-chip" title={chip.preview ?? chip.target}>
          <ActionMenu
            label={chip.label}
            placement="top-start"
            items={props.buildMenuItems(chip)}
            renderTrigger={({ toggle }) => (
              <button
                type="button"
                className="inline-flex min-w-0 items-center gap-1"
                onClick={toggle}
                onContextMenu={(event) => {
                  event.preventDefault();
                  toggle();
                }}
              >
                <Icon name={chip.kind === 'file' ? 'file-code' : 'file-text'} size={12} />
                <span className="truncate">@{chip.label}</span>
              </button>
            )}
          />
          <IconButton
            size="xs"
            icon="x"
            aria-label={t('composer.removeRefAria', { label: chip.label })}
            onClick={() => props.onRemoveChip(chip.id)}
          />
        </span>
      ))}
    </div>
  );
}
