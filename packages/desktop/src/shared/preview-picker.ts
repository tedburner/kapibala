/** 预览面板拾取到的单个 DOM 元素有界快照（严禁包含密码值、Cookie 或本地存储）。 */
export interface PickedPreviewElement {
  readonly selector: string;
  readonly tagName: string;
  readonly id?: string;
  readonly classList: readonly string[];
  readonly textPreview: string;
  readonly outerHtmlSnippet: string;
  readonly computedStyles: Readonly<Record<string, string>>;
  readonly rect: {
    readonly width: number;
    readonly height: number;
  };
}

const ALLOWED_STYLE_KEYS = new Set([
  'display',
  'position',
  'width',
  'height',
  'padding',
  'margin',
  'gap',
  'flexDirection',
  'alignItems',
  'justifyContent',
  'color',
  'backgroundColor',
  'fontSize',
  'fontWeight',
]);

/**
 * 构造运行在受控沙箱或本机回环子帧内的只读一次性元素拾取脚本源码（IIFE 返回 Promise）。
 *
 * 安全约束：
 * - 绝不读取 `document.cookie`、`localStorage`、`sessionStorage` 或 `input[type="password"]` 的值；
 * - 克隆目标子树并清除所有后代密码框、隐藏域与敏感字段的 `value` 属性后再序列化 HTML/文本；
 * - 文本上限 512 字符、HTML 片段上限 4,096 字符、计算样式仅采 14 项白名单布局/字体/颜色属性；
 * - 按 `Escape`、父级主动取消或完成一次点击后立即摘除全局监听器与高亮遮罩，零残留副作用。
 */
export function buildLoopbackOneShotPickerScript(): string {
  return `(() => new Promise((resolve) => {
    if (typeof window.__kpblCancelPicker === 'function') {
      try { window.__kpblCancelPicker(); } catch {}
    }
    const STYLE_KEYS = ['display','position','width','height','padding','margin','gap','flexDirection','alignItems','justifyContent','color','backgroundColor','fontSize','fontWeight'];
    const SENSITIVE_SELECTOR = 'input[type="password"],input[type="hidden"],input[autocomplete*="password" i],input[name*="token" i],input[name*="secret" i],input[name*="password" i]';
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #d97706;background:rgba(217,119,6,0.12);border-radius:3px;transition:all 60ms ease;';
    document.documentElement.appendChild(overlay);
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      try { delete window.__kpblCancelPicker; } catch {}
      resolve(val);
    };
    window.__kpblCancelPicker = () => finish(null);
    const buildSelector = (el) => {
      if (el.id) return '#' + CSS.escape(el.id);
      const parts = [];
      let cur = el;
      while (cur && cur.nodeType === 1 && parts.length < 4) {
        let seg = cur.tagName.toLowerCase();
        if (cur.classList && cur.classList.length > 0) {
          seg += '.' + Array.from(cur.classList).slice(0, 2).map((c) => CSS.escape(c)).join('.');
        }
        parts.unshift(seg);
        cur = cur.parentElement;
      }
      return parts.join(' > ');
    };
    const onMove = (e) => {
      const target = e.target;
      if (!(target instanceof Element) || target === overlay) return;
      const r = target.getBoundingClientRect();
      overlay.style.left = r.left + 'px';
      overlay.style.top = r.top + 'px';
      overlay.style.width = r.width + 'px';
      overlay.style.height = r.height + 'px';
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(null);
      }
    };
    const scrubSensitiveClone = (el) => {
      const clone = el.cloneNode(true);
      if (!(clone instanceof Element)) return { html: '', text: '' };
      if (clone.matches && clone.matches(SENSITIVE_SELECTOR)) {
        clone.removeAttribute('value');
        return { html: '<input type="password" />', text: '' };
      }
      const descendants = clone.querySelectorAll ? clone.querySelectorAll(SENSITIVE_SELECTOR) : [];
      for (const node of descendants) {
        node.removeAttribute('value');
        node.textContent = '';
      }
      return { html: clone.outerHTML || '', text: clone.textContent || '' };
    };
    const onClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const target = e.target;
      if (!(target instanceof Element)) { finish(null); return; }
      const isPassword = target instanceof HTMLInputElement && target.type === 'password';
      const cs = window.getComputedStyle(target);
      const styles = {};
      for (const k of STYLE_KEYS) {
        const v = cs[k];
        if (v) styles[k] = String(v).slice(0, 120);
      }
      const r = target.getBoundingClientRect();
      const scrubbed = isPassword ? { html: '<input type="password" />', text: '' } : scrubSensitiveClone(target);
      finish({
        selector: buildSelector(target).slice(0, 256),
        tagName: target.tagName.toLowerCase(),
        ...(target.id ? { id: target.id.slice(0, 128) } : {}),
        classList: Array.from(target.classList || []).slice(0, 16).map((c) => String(c).slice(0, 64)),
        textPreview: scrubbed.text.replace(/\\s+/g, ' ').trim().slice(0, 512),
        outerHtmlSnippet: scrubbed.html.slice(0, 4096),
        computedStyles: styles,
        rect: { width: Math.round(r.width), height: Math.round(r.height) },
      });
    };
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
  }))()`;
}

/** 构造取消子帧拾取脚本，用于父页面主动退出拾取模式时清理遮罩与监听器。 */
export function buildCancelPickerScript(): string {
  return `(() => { if (typeof window.__kpblCancelPicker === 'function') { try { window.__kpblCancelPicker(); } catch {} } })()`;
}

/**
 * 在 Main IPC 边界严格校验并裁剪从子帧回传的拾取结果，防不受信任页面伪造超长或畸形对象。
 */
export function sanitizePickedPreviewElement(raw: unknown): PickedPreviewElement | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.selector !== 'string' || typeof obj.tagName !== 'string') return null;
  const selector = obj.selector
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 256);
  const tagName = obj.tagName
    .replace(/[^a-z0-9_-]/gi, '')
    .toLowerCase()
    .slice(0, 64);
  if (!selector || !tagName) return null;
  const id =
    typeof obj.id === 'string' && obj.id.trim()
      ? obj.id
          .replace(/[\r\n]+/g, '')
          .trim()
          .slice(0, 128)
      : undefined;
  const classList = Array.isArray(obj.classList)
    ? obj.classList
        .filter((c): c is string => typeof c === 'string' && c.length > 0)
        .slice(0, 16)
        .map((c) => c.replace(/[\r\n]+/g, '').slice(0, 64))
    : [];
  const textPreview =
    typeof obj.textPreview === 'string'
      ? obj.textPreview.replace(/\s+/g, ' ').trim().slice(0, 512)
      : '';
  const outerHtmlSnippet =
    typeof obj.outerHtmlSnippet === 'string' ? obj.outerHtmlSnippet.slice(0, 4096) : '';
  const computedStyles: Record<string, string> = {};
  if (
    obj.computedStyles &&
    typeof obj.computedStyles === 'object' &&
    !Array.isArray(obj.computedStyles)
  ) {
    for (const [k, v] of Object.entries(obj.computedStyles as Record<string, unknown>)) {
      if (ALLOWED_STYLE_KEYS.has(k) && typeof v === 'string' && v.trim()) {
        computedStyles[k] = v.replace(/[\r\n]+/g, ' ').slice(0, 120);
      }
    }
  }
  const rectRaw =
    obj.rect && typeof obj.rect === 'object' ? (obj.rect as Record<string, unknown>) : {};
  const width =
    typeof rectRaw.width === 'number' && Number.isFinite(rectRaw.width)
      ? Math.max(0, Math.min(100_000, Math.round(rectRaw.width)))
      : 0;
  const height =
    typeof rectRaw.height === 'number' && Number.isFinite(rectRaw.height)
      ? Math.max(0, Math.min(100_000, Math.round(rectRaw.height)))
      : 0;
  return {
    selector,
    tagName,
    ...(id ? { id } : {}),
    classList,
    textPreview,
    outerHtmlSnippet,
    computedStyles,
    rect: { width, height },
  };
}

function escapeClosingTag(text: string): string {
  return text.replace(/<\/preview-element\s*>/gi, '&lt;/preview-element&gt;');
}

/**
 * 将拾取到的预览元素格式化为紧凑 `<preview-element>` 上下文片段，便于直接贴入会话输入框指导 Agent 调整 UI。
 */
export function formatPickedElementForComposer(el: PickedPreviewElement): string {
  const stylesLine = Object.entries(el.computedStyles)
    .map(([k, v]) => `${k}: ${v}`)
    .join('; ');
  const safeSelector = el.selector.replace(/"/g, '&quot;');
  const lines = [
    `<preview-element selector="${safeSelector}" tag="${el.tagName}" size="${el.rect.width}x${el.rect.height}">`,
    el.textPreview ? `text: ${escapeClosingTag(el.textPreview)}` : '',
    stylesLine ? `styles: ${escapeClosingTag(stylesLine)}` : '',
    el.outerHtmlSnippet ? `html:\n${escapeClosingTag(el.outerHtmlSnippet)}` : '',
    '</preview-element>',
  ].filter(Boolean);
  return lines.join('\n');
}
