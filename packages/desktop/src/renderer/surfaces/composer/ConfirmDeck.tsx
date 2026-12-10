import { useEffect, useMemo, useRef } from 'react';
import { useI18n } from '../../i18n.js';
import { type PendingConfirmItem, resolveConfirm, useConfirmStore } from '../../stores/index.js';
import { Button, Icon, MiddleTruncate } from '../../ui/index.js';

/**
 * 输入框上方「待确认操作」卡片层（017 §6.4 确认层，与 `ApprovalDeck` 同位独立堆叠）。
 *
 * 契约与边界：
 * - 严格暴露 `region[aria-label="待确认操作"]`；承载工作台破坏性操作（检查点还原冲突、撤销全部变更等）
 *   的二次复核，**不承载运行期权限审批**（那条链路属于 `ApprovalDeck` 与宿主审批通道）；
 * - 危险动作按钮使用 `danger` 变体并要求显式点击，初始焦点锁定在「取消」安全按钮（沿用旧确认模态的
 *   防误触回车语义）；Escape 取消最新入队条目；
 * - 无超时语义：条目在用户决策前常驻，会话切换不隐式丢弃（决策权始终留给用户）。
 */
export interface ConfirmDeckProps {
  /** 当前活跃会话键：仅展示属于该会话（或未绑定会话）的确认项，杜绝跨会话误触破坏性操作。 */
  readonly sessionKey?: string | null;
  /** 可选受控条目：SSR 单测或宿主装配注入；缺省读全局确认 store（运行时常态路径）。 */
  readonly pending?: readonly PendingConfirmItem[];
  /** 可选决策处理：与 `pending` 配对使用；缺省写回全局确认 store。 */
  readonly onResolve?: (id: string, confirmed: boolean) => void;
}

export function ConfirmDeck({
  sessionKey,
  pending: controlledPending,
  onResolve,
}: ConfirmDeckProps = {}) {
  const { t } = useI18n();
  const storePending = useConfirmStore((state) => state.pending);
  const rawPending = controlledPending ?? storePending;
  const pending = useMemo(
    () =>
      sessionKey === undefined
        ? rawPending
        : rawPending.filter(
            (item) => item.sessionKey === undefined || item.sessionKey === sessionKey,
          ),
    [rawPending, sessionKey],
  );
  const topConfirmId = pending.at(-1)?.id;
  const resolve = onResolve ?? resolveConfirm;
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (topConfirmId) cancelRef.current?.focus();
  }, [topConfirmId]);

  useEffect(() => {
    if (pending.length === 0) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      /* 原生模态框或顶层浮层打开时，将 Escape 留给更上层面板，避免一次按键同时关闭两层。 */
      if (
        typeof document !== 'undefined' &&
        document.querySelector('dialog[open], [popover]:popover-open, [popover][data-open="true"]')
      ) {
        return;
      }
      const latest = pending.at(-1);
      if (!latest) return;
      event.preventDefault();
      resolve(latest.id, false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pending, resolve]);

  if (pending.length === 0) return null;

  return (
    // biome-ignore lint/a11y/useSemanticElements lint/a11y/noRedundantRoles: 显式输出 role="region" 以同时满足纯字符串 SSR 单测与 Chromium 无障碍地标契约（017 §7）。
    <section role="region" aria-label={t('confirm.deckAria')} className="kpbl-confirm-deck">
      {pending.map((item, index) => {
        const isTopmost = index === pending.length - 1;
        return (
          <div key={item.id} className="kpbl-confirm-card">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex min-w-0 items-center gap-2">
                <span
                  style={{ color: 'var(--kpbl-status-danger)' }}
                  className="inline-flex shrink-0"
                >
                  <Icon name="shield-warning" size={15} />
                </span>
                <span
                  className="truncate text-sm font-medium"
                  style={{ color: 'var(--kpbl-ink-strong)' }}
                >
                  {item.title}
                </span>
                {pending.length > 1 ? (
                  <span
                    className="font-mono text-xs kpbl-tabular"
                    style={{ color: 'var(--kpbl-ink-subtle)' }}
                  >
                    {`${index + 1}/${pending.length}`}
                  </span>
                ) : null}
              </div>
            </div>

            {item.description ? (
              <p className="m-0 text-xs" style={{ color: 'var(--kpbl-ink-default)' }}>
                {item.description}
              </p>
            ) : null}

            {item.details && item.details.length > 0 ? (
              <ul className="kpbl-confirm-details">
                {item.details.map((line) => (
                  <li key={line}>
                    <MiddleTruncate text={line} mono maxChars={56} />
                  </li>
                ))}
              </ul>
            ) : null}

            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                ref={isTopmost ? cancelRef : undefined}
                size="sm"
                variant="outline"
                title={isTopmost ? `${item.cancelLabel}（Esc）` : item.cancelLabel}
                onClick={() => resolve(item.id, false)}
              >
                {item.cancelLabel}
              </Button>
              <Button size="sm" variant="danger" onClick={() => resolve(item.id, true)}>
                {item.confirmLabel}
              </Button>
            </div>
          </div>
        );
      })}
    </section>
  );
}
