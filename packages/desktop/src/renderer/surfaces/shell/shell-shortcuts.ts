import type { UnifiedApprovalItem } from '../../adapters/index.js';

/** 四视口响应式布局档位（017 §2.2：`>=1280` 标准、`1024..1279` 紧凑、`800..1023` 最小门禁）。 */
export type ShellViewportTier = 'standard' | 'compact' | 'minimal';

/** 根据窗口像素宽度计算当前响应式布局档位。 */
export function resolveViewportTier(width: number): ShellViewportTier {
  if (width >= 1280) return 'standard';
  if (width >= 1024) return 'compact';
  return 'minimal';
}

/** 全局键盘事件最小结构，便于在无浏览器 DOM 的 Node 测试中直接验证快捷键分发。 */
export interface ShortcutKeyEventLike {
  readonly key: string;
  readonly code?: string;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly defaultPrevented?: boolean;
  readonly isEditableTarget?: boolean;
  readonly isTerminalTarget?: boolean;
  readonly isInsideApprovalDeck?: boolean;
  readonly hasOpenNativeModalOrPopover?: boolean;
  preventDefault?: () => void;
}

/** `dispatchAppShellShortcut` 所需的上下文回调集合。 */
export interface ShortcutDispatchContext {
  readonly viewportWidth: number;
  readonly activeSurface: 'workspace' | 'settings' | 'insights' | 'automations';
  readonly activeSessionKey: string | null;
  /** 首页可传工作区作用域给工作台开关，其余会话捷径仍用真实会话。 */
  readonly workbenchKey?: string | null;
  readonly topApproval?: UnifiedApprovalItem;
  readonly onToggleCommandPalette: () => void;
  readonly onToggleSettings: () => void;
  readonly onToggleRail: (viewportWidth: number) => void;
  readonly onToggleWorkbench: (sessionKey: string) => void;
  readonly onNewConversation: () => void;
  readonly onActivateWorkbenchTab: (sessionKey: string, index: number) => void;
  readonly onApprovalShortcut?: (approvalId: string, actionId: string) => void;
  readonly onEscapeLayer: () => boolean;
}

/**
 * 纯函数分发全局键盘快捷键（017 §2.3）：
 * - `⌘/Ctrl + K | , | B | J | N | 1..6`；
 * - 设置独占主舞台时忽略 `⌘/Ctrl + B`，保留工作区侧栏偏好；
 * - 焦点位于审批卡内部时单键 `Y / N`，或非终端区域的 `⌘/Ctrl + Shift + Y / N`（按物理键位 `KeyY / KeyN` 匹配）触发栈顶审批单的批准一次/拒绝，避免 Win/Linux Alt 菜单栏与 macOS Option 死键冲突，并禁止快捷键扩大授权范围（`S`）；
 * - `Esc` 按「Popover/Modal -> 命令面板 -> 窄屏覆盖抽屉/工作台 -> 壳内设置回退会话」顺序逐层收起。
 */
export function dispatchAppShellShortcut(
  event: ShortcutKeyEventLike,
  ctx: ShortcutDispatchContext,
): boolean {
  if (event.defaultPrevented) return false;
  const mod = Boolean(event.metaKey || event.ctrlKey);
  const lower = event.key.toLowerCase();

  if (mod && !event.altKey && !event.shiftKey) {
    if (lower === 'k') {
      event.preventDefault?.();
      ctx.onToggleCommandPalette();
      return true;
    }
    // 原生模态框或浮层打开时，禁止底层工作区/导航快捷键穿透触发。
    if (event.hasOpenNativeModalOrPopover) return false;
    if (event.key === ',') {
      event.preventDefault?.();
      ctx.onToggleSettings();
      return true;
    }
    if (lower === 'b' && ctx.activeSurface === 'workspace') {
      event.preventDefault?.();
      ctx.onToggleRail(ctx.viewportWidth);
      return true;
    }
    if (lower === 'j') {
      const workbenchKey = ctx.workbenchKey ?? ctx.activeSessionKey;
      if (ctx.activeSurface === 'workspace' && workbenchKey) {
        event.preventDefault?.();
        ctx.onToggleWorkbench(workbenchKey);
        return true;
      }
      return false;
    }
    if (lower === 'n') {
      event.preventDefault?.();
      ctx.onNewConversation();
      return true;
    }
    if (event.key >= '1' && event.key <= '6') {
      if (ctx.activeSurface === 'workspace' && ctx.activeSessionKey) {
        event.preventDefault?.();
        ctx.onActivateWorkbenchTab(ctx.activeSessionKey, Number(event.key) - 1);
        return true;
      }
      return false;
    }
  }

  if (
    !event.altKey &&
    !event.hasOpenNativeModalOrPopover &&
    ctx.activeSurface === 'workspace' &&
    ctx.topApproval &&
    ctx.onApprovalShortcut
  ) {
    const isGlobalApprovalChord = mod && Boolean(event.shiftKey) && !event.isTerminalTarget;
    const isDeckSingleKey =
      !mod && !event.shiftKey && !event.isEditableTarget && Boolean(event.isInsideApprovalDeck);
    if (isGlobalApprovalChord || isDeckSingleKey) {
      const hint =
        event.code === 'KeyY'
          ? 'Y'
          : event.code === 'KeyN'
            ? 'N'
            : event.key.toUpperCase() === 'Y'
              ? 'Y'
              : event.key.toUpperCase() === 'N'
                ? 'N'
                : undefined;
      if (hint) {
        const matched = ctx.topApproval.actions.find((act) => act.shortcutHint === hint);
        if (matched) {
          event.preventDefault?.();
          ctx.onApprovalShortcut(ctx.topApproval.id, matched.id);
          return true;
        }
      }
    }
  }

  if (event.key === 'Escape' && !event.hasOpenNativeModalOrPopover) {
    if (ctx.onEscapeLayer()) {
      event.preventDefault?.();
      return true;
    }
  }

  return false;
}

/**
 * 判断事件目标或当前焦点元素是否处于文本输入控件或内置终端容器（`.kpbl-terminal-pane` / `.xterm`）内部：
 * 即使终端 Shell 已退出或 `@xterm/xterm` 仍在懒加载，焦点位于终端面板内时也强制屏蔽单键 `Y / S / N` 审批快捷键防误触。
 */
export function isEditableElement(target: EventTarget | null): boolean {
  const inspectNode = (candidate: EventTarget | null): boolean => {
    if (!candidate || typeof (candidate as HTMLElement).tagName !== 'string') return false;
    const el = candidate as HTMLElement;
    if (typeof el.closest === 'function' && el.closest('.kpbl-terminal-pane, .xterm')) {
      return true;
    }
    const tag = el.tagName.toLowerCase();
    return (
      tag === 'input' ||
      tag === 'textarea' ||
      tag === 'select' ||
      el.isContentEditable ||
      el.getAttribute?.('contenteditable') === 'true'
    );
  };
  if (inspectNode(target)) return true;
  if (
    typeof document !== 'undefined' &&
    document.activeElement &&
    document.activeElement !== target
  ) {
    return inspectNode(document.activeElement);
  }
  return false;
}

/** 判断事件目标或当前焦点是否位于内置终端容器（`.kpbl-terminal-pane` / `.xterm`）内部。 */
export function isTerminalElement(target: EventTarget | null): boolean {
  const inspectNode = (candidate: EventTarget | null): boolean => {
    if (!candidate || typeof (candidate as HTMLElement).closest !== 'function') return false;
    return Boolean((candidate as HTMLElement).closest('.kpbl-terminal-pane, .xterm'));
  };
  if (inspectNode(target)) return true;
  if (
    typeof document !== 'undefined' &&
    document.activeElement &&
    document.activeElement !== target
  ) {
    return inspectNode(document.activeElement);
  }
  return false;
}

/** 判断事件目标或当前焦点是否位于内联审批卡（`.kpbl-approval-deck`）内部，用于限定无修饰单键 `Y / N` 仅在显式聚焦审批区时生效。 */
export function isInsideApprovalDeckElement(target: EventTarget | null): boolean {
  const inspectNode = (candidate: EventTarget | null): boolean => {
    if (!candidate || typeof (candidate as HTMLElement).closest !== 'function') return false;
    return Boolean((candidate as HTMLElement).closest('.kpbl-approval-deck'));
  };
  if (inspectNode(target)) return true;
  if (
    typeof document !== 'undefined' &&
    document.activeElement &&
    document.activeElement !== target
  ) {
    return inspectNode(document.activeElement);
  }
  return false;
}
