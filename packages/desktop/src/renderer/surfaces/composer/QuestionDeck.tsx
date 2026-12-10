import type {
  ViewQuestionAnswer,
  ViewQuestionRequest,
  ViewQuestionResolution,
} from '@kiturone/kapibala-host/view-model';
import { useCallback, useEffect, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { useSessionStore } from '../../stores/index.js';
import { Badge, Button, Icon, Kbd, TextField } from '../../ui/index.js';
import { isEditableElement } from '../shell/shell-shortcuts.js';
import { sanitizeApprovalDisplayText } from './ApprovalDeck.js';

/**
 * 纯函数判定结构化提问卡内回车/主按钮的目标动作：
 * 未填写任何有效选项或自定义说明时无论是否末题都返回 `'noop'`，防止回车跳过中间题校验。
 */
export function resolveQuestionPrimaryAction(
  hasCurrentAnswer: boolean,
  isLastStep: boolean,
): 'noop' | 'next' | 'submit' {
  if (!hasCurrentAnswer) return 'noop';
  return isLastStep ? 'submit' : 'next';
}

/**
 * 纯函数判定 `QuestionDeck` 的全局数字键 `1..5` 点选快捷键是否应让位：
 * 与 `AppShell` 保持同一套可编辑元素/内置终端容器/顶层原生模态与 Popover 守卫边界。
 */
export function isQuestionDigitShortcutBlocked(
  target: EventTarget | null,
  hasOpenNativeModalOrPopover: boolean,
): boolean {
  return hasOpenNativeModalOrPopover || isEditableElement(target);
}

/**
 * `QuestionDeck` 入参契约（019 §4.3）：
 * - 在 `ComposerDock` 内与 `ApprovalDeck` 同槽位渲染原生无障碍结构化提问叠卡；
 * - 支持数字键 `1..5` 点选（焦点位于文本输入控件内时自动让位）、单选/多选切换、自由补充输入及「跳过，由 AI 自行决定」。
 */
export interface QuestionDeckProps {
  readonly sessionKey?: string | null;
  readonly request?: ViewQuestionRequest | null;
  readonly answeringIds?: Readonly<Record<string, boolean>>;
  readonly onSubmit?: (
    requestId: string,
    resolution: ViewQuestionResolution,
  ) => void | Promise<void>;
}

/**
 * 内联非阻断结构化交互澄清叠卡（`QuestionDeck`）。
 */
export function QuestionDeck({ request, answeringIds, onSubmit }: QuestionDeckProps) {
  const { t } = useI18n();
  const storeAnsweringIds = useSessionStore((s) => s.answeringQuestionIds);
  const storeAnswerQuestion = useSessionStore((s) => s.answerQuestion);

  const [ownerRequestId, setOwnerRequestId] = useState<string>(request?.requestId ?? '');
  const [stepIndex, setStepIndex] = useState(0);
  const [selectedById, setSelectedById] = useState<Readonly<Record<string, readonly string[]>>>({});
  const [customById, setCustomById] = useState<Readonly<Record<string, string>>>({});

  if ((request?.requestId ?? '') !== ownerRequestId) {
    setOwnerRequestId(request?.requestId ?? '');
    setStepIndex(0);
    setSelectedById({});
    setCustomById({});
  }

  const totalQuestions = request?.questions.length ?? 0;
  const clampedStep = totalQuestions > 0 ? Math.min(stepIndex, totalQuestions - 1) : 0;
  const currentQuestion = request?.questions[clampedStep];
  const effectiveSubmitting = request
    ? Boolean((answeringIds ?? storeAnsweringIds)[request.requestId])
    : false;

  const toggleOption = useCallback(
    (questionId: string, label: string, multiSelect: boolean) => {
      if (effectiveSubmitting) return;
      setSelectedById((prev) => {
        const existing = prev[questionId] ?? [];
        if (multiSelect) {
          const next = existing.includes(label)
            ? existing.filter((item) => item !== label)
            : [...existing, label];
          return { ...prev, [questionId]: next };
        }
        return {
          ...prev,
          [questionId]: existing[0] === label ? [] : [label],
        };
      });
    },
    [effectiveSubmitting],
  );

  useEffect(() => {
    if (!request || !currentQuestion || effectiveSubmitting || typeof window === 'undefined') {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const hasOpenNativeModalOrPopover =
        typeof document !== 'undefined' &&
        Boolean(
          document.querySelector(
            'dialog[open], [popover]:popover-open, [popover][data-open="true"]',
          ),
        );
      if (isQuestionDigitShortcutBlocked(event.target, hasOpenNativeModalOrPopover)) {
        return;
      }
      if (event.key >= '1' && event.key <= '5') {
        const optionIndex = Number(event.key) - 1;
        const matched = currentQuestion.options[optionIndex];
        if (matched) {
          event.preventDefault();
          toggleOption(currentQuestion.id, matched.label, Boolean(currentQuestion.multiSelect));
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentQuestion, effectiveSubmitting, request, toggleOption]);

  if (!request || !currentQuestion) return null;

  const currentSelected = selectedById[currentQuestion.id] ?? [];
  const currentCustom = customById[currentQuestion.id] ?? '';
  const hasCurrentAnswer = currentSelected.length > 0 || currentCustom.trim().length > 0;
  const isLastStep = clampedStep >= totalQuestions - 1;

  const dispatchResolution = (resolution: ViewQuestionResolution) => {
    if (effectiveSubmitting) return;
    if (onSubmit) {
      void onSubmit(request.requestId, resolution);
      return;
    }
    void storeAnswerQuestion(request.requestId, resolution);
  };

  const handleSubmitAnswers = () => {
    const answers: Record<string, ViewQuestionAnswer> = {};
    for (const q of request.questions) {
      const labels = [...(selectedById[q.id] ?? [])];
      const custom = (customById[q.id] ?? '').trim();
      answers[q.id] = {
        selectedLabels: q.multiSelect ? labels : labels.slice(0, 1),
        ...(custom ? { customText: custom } : {}),
      };
    }
    dispatchResolution({ status: 'answered', answers });
  };

  const handlePrimaryAction = () => {
    const action = resolveQuestionPrimaryAction(hasCurrentAnswer, isLastStep);
    if (action === 'noop') return;
    if (action === 'next') {
      setStepIndex((idx) => Math.min(totalQuestions - 1, idx + 1));
      return;
    }
    handleSubmitAnswers();
  };

  const cleanHeader = currentQuestion.header
    ? sanitizeApprovalDisplayText(currentQuestion.header)
    : undefined;
  const cleanQuestion = sanitizeApprovalDisplayText(currentQuestion.question);

  return (
    // biome-ignore lint/a11y/useSemanticElements lint/a11y/noRedundantRoles: 显式暴露 role="region" 与 ApprovalDeck 地标契约保持一致。
    <section role="region" aria-label={t('question.landmark')} className="kpbl-question-deck">
      <div className="kpbl-question-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex min-w-0 flex-wrap items-center gap-2">
            <span style={{ color: 'var(--kpbl-status-info)' }} className="inline-flex shrink-0">
              <Icon name="lightbulb" size={15} />
            </span>
            <Badge tone="info">{cleanHeader || t('question.badge')}</Badge>
            <Badge outline>
              {currentQuestion.multiSelect
                ? t('question.multiSelectBadge')
                : t('question.singleSelectBadge')}
            </Badge>
          </div>

          {totalQuestions > 1 ? (
            <Badge>
              {t('question.stepOf', {
                current: String(clampedStep + 1),
                total: String(totalQuestions),
              })}
            </Badge>
          ) : null}
        </div>

        <p className="m-0 text-sm font-medium" style={{ color: 'var(--kpbl-ink-strong)' }}>
          {cleanQuestion}
        </p>

        <div
          role={currentQuestion.multiSelect ? 'group' : 'radiogroup'}
          aria-label={cleanQuestion}
          className="flex flex-col gap-1.5"
        >
          {currentQuestion.options.map((opt, index) => {
            const isSelected = currentSelected.includes(opt.label);
            const cleanOptLabel = sanitizeApprovalDisplayText(opt.label);
            const cleanOptDesc = opt.description
              ? sanitizeApprovalDisplayText(opt.description)
              : undefined;
            return (
              <button
                key={opt.label}
                type="button"
                role={currentQuestion.multiSelect ? 'checkbox' : 'radio'}
                aria-checked={isSelected}
                data-selected={isSelected ? 'true' : 'false'}
                disabled={effectiveSubmitting}
                className="kpbl-question-option"
                onClick={() =>
                  toggleOption(currentQuestion.id, opt.label, Boolean(currentQuestion.multiSelect))
                }
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <span
                    className="mt-0.5 inline-flex shrink-0"
                    style={{
                      color: isSelected ? 'var(--kpbl-status-info)' : 'var(--kpbl-ink-subtle)',
                    }}
                  >
                    <Icon name={isSelected ? 'check-circle' : 'circle'} size={14} />
                  </span>
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className={isSelected ? 'text-xs font-semibold' : 'text-xs font-medium'}>
                      {cleanOptLabel}
                    </span>
                    {cleanOptDesc ? (
                      <span className="text-xs" style={{ color: 'var(--kpbl-ink-subtle)' }}>
                        {cleanOptDesc}
                      </span>
                    ) : null}
                  </div>
                </div>
                {index < 5 ? <Kbd aria-hidden="true">{String(index + 1)}</Kbd> : null}
              </button>
            );
          })}
        </div>

        <TextField
          containerClassName="kpbl-question-custom-field"
          aria-label={t('question.otherLabel')}
          placeholder={t('question.otherPlaceholder')}
          value={currentCustom}
          disabled={effectiveSubmitting}
          onValueChange={(val) =>
            setCustomById((prev) => ({
              ...prev,
              [currentQuestion.id]: val,
            }))
          }
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              handlePrimaryAction();
            }
          }}
        />

        <div className="kpbl-question-footer">
          <Button
            size="xs"
            variant="ghost"
            disabled={effectiveSubmitting}
            onClick={() => dispatchResolution({ status: 'skipped', answers: {} })}
          >
            {t('question.skipBtn')}
          </Button>

          <div className="inline-flex flex-wrap items-center gap-2">
            {clampedStep > 0 ? (
              <Button
                size="sm"
                variant="outline"
                disabled={effectiveSubmitting}
                onClick={() => setStepIndex((idx) => Math.max(0, idx - 1))}
              >
                {t('question.prevBtn')}
              </Button>
            ) : null}

            {!isLastStep ? (
              <Button
                size="sm"
                variant="solid"
                disabled={effectiveSubmitting || !hasCurrentAnswer}
                onClick={() => setStepIndex((idx) => Math.min(totalQuestions - 1, idx + 1))}
              >
                {t('question.nextBtn')}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="solid"
                disabled={effectiveSubmitting || !hasCurrentAnswer}
                onClick={handleSubmitAnswers}
              >
                {effectiveSubmitting ? t('question.submittingBtn') : t('question.submitBtn')}
              </Button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
