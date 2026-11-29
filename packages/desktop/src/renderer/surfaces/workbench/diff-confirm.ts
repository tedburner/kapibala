import type { TranslationKey } from '../../i18n.js';
import type { ConfirmRequestInput } from '../../stores/index.js';
import type { DiffRestoreTarget } from './DiffWorktreePanel.js';

/** 渲染层翻译签名；与 `useI18n` 的 `t` 保持形状兼容（键为词典推导的严格字面量联合）。 */
type Translate = (
  key: TranslationKey,
  params?: Readonly<Record<string, string | number>>,
) => string;

/**
 * 构造「撤销全部会话变更」的确认条目（017 §6.4 确认层）。
 *
 * 约束：确认后回滚目标固定为会话起点（`targetOrdinal: -1`），按钮文案与旧确认模态逐字一致，
 * 保证「取消」安全语义与桌面 e2e 可访问名契约不漂移。
 */
export function buildSessionRevertConfirmInput(
  t: Translate,
  checkpointCount: number,
  sessionKey?: string,
): ConfirmRequestInput {
  return {
    ...(sessionKey ? { sessionKey } : {}),
    title: t('diff.revertSessionConfirmTitle'),
    description: t('diff.revertSessionConfirmDesc', { count: checkpointCount }),
    confirmLabel: t('diff.revertSessionConfirmAction'),
    cancelLabel: t('general.cancel'),
  };
}

/**
 * 构造「检查点还原遇手动修改冲突」的强制覆盖确认条目。
 *
 * 约束：冲突文件清单经 `details` 以等宽行呈现；`target` 只用于选择会话级/轮次级的描述文案，
 * 确认后由调用方对**同一目标**原地强制重试，本函数不做任何裁决。
 */
export function buildConflictConfirmInput(
  t: Translate,
  conflicts: readonly string[],
  target: DiffRestoreTarget,
  sessionKey?: string,
): ConfirmRequestInput {
  return {
    ...(sessionKey ? { sessionKey } : {}),
    title: t('diff.conflictTitle'),
    description:
      target.scope === 'session'
        ? t('diff.conflictSessionDesc')
        : t('diff.conflictDesc', { ordinal: target.displayOrdinal ?? 0 }),
    details: conflicts,
    confirmLabel: t('diff.forceRestoreBtn'),
    cancelLabel: t('general.cancel'),
  };
}
