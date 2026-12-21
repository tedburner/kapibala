import type { Locator, Page } from '@playwright/test';

/** 两个互不包含的可交互控件在可视区域内发生几何重叠的记录。 */
export interface ControlOverlap {
  a: string;
  b: string;
  width: number;
  height: number;
}

/** 交互控件可见中心点被其他元素遮挡导致指针无法命中的记录。 */
export interface ControlOcclusion {
  target: string;
  coveredBy: string;
}

/** 交互控件重叠与点击可达性巡检结果。 */
export interface ControlClashReport {
  /** 本次巡检纳入测量的可见交互控件总数，用于防空扫（断言 count > 0）。 */
  count: number;
  crossed: ControlOverlap[];
  covered: ControlOcclusion[];
}

/** 单行文字的字形墨迹超出祖先 `overflow-y` 裁切框的记录。 */
export interface InkClipIssue {
  where: string;
  clippedBy: string;
  words: string;
  lostPx: number;
  fontSize: number;
}

/** 字形裁切巡检结果。 */
export interface InkClipReport {
  checked: number;
  clipped: InkClipIssue[];
}

/** 单行按钮/标签页文字垂直偏心或超出内容盒的记录。 */
export interface ButtonAlignmentIssue {
  where: string;
  words: string;
  offsetPx: number;
  overflowPx: number;
  height: number;
}

/** 单行控件排版对齐巡检结果。 */
export interface ButtonAlignmentReport {
  checked: number;
  misaligned: ButtonAlignmentIssue[];
}

/** 运行时主题切换的帧级同步巡检结果。 */
export interface ThemeSwitchFrameReport {
  /** 颜色确实发生变化的可见元素数量（用于防空扫）。 */
  changedCount: number;
  /** 首帧变化之后才跟进变色的滞后元素列表；空数组表示同帧无撕裂。 */
  late: string[];
}

/**
 * 巡检目标容器内的可见交互控件是否存在两两重叠或中心点被遮挡。
 *
 * 前置约束：容器已稳定渲染且处于可见状态；仅测量可视占比 ≥ 60% 的启用的交互控件，
 * 避免滚动容器边缘半露元素产生误报。
 * 设计取舍：同时检查几何矩形相交与 `document.elementFromPoint` 命中，
 * 分别拦截负 margin 挤叠与浮层/伪元素遮挡两类真实点击失效。
 */
export async function inspectControlClashes(surface: Locator): Promise<ControlClashReport> {
  return surface.evaluate((root): ControlClashReport => {
    const selector = [
      'button',
      'a[href]',
      'input:not([type=hidden])',
      'select',
      'textarea',
      'summary',
      '[role=button]',
      '[role=tab]',
      '[role=switch]',
      '[role=checkbox]',
      '[role=radio]',
      '[role=menuitem]',
      '[role=menuitemradio]',
      '[contenteditable=true]',
    ].join(', ');

    const describeElement = (el: Element): string => {
      const parts: string[] = [];
      for (
        let node: Element | null = el;
        node && node !== document.body && parts.length < 4;
        node = node.parentElement
      ) {
        let label = node.tagName.toLowerCase();
        if (node.id) {
          parts.unshift(`${label}#${node.id}`);
          break;
        }
        const classes = Array.from(node.classList).slice(0, 2).join('.');
        if (classes) label += `.${classes}`;
        parts.unshift(label);
      }
      const text = (
        el.getAttribute('aria-label') ||
        el.textContent ||
        (el as HTMLInputElement).value ||
        ''
      )
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 24);
      return text ? `${parts.join(' > ')} "${text}"` : parts.join(' > ');
    };

    const visibleRect = (el: Element) => {
      const rect = el.getBoundingClientRect();
      let x0 = rect.left;
      let y0 = rect.top;
      let x1 = rect.right;
      let y1 = rect.bottom;
      for (let parent = el.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (
          style.overflowX !== 'visible' ||
          style.overflowY !== 'visible' ||
          style.clipPath !== 'none'
        ) {
          const clip = parent.getBoundingClientRect();
          x0 = Math.max(x0, clip.left);
          y0 = Math.max(y0, clip.top);
          x1 = Math.min(x1, clip.right);
          y1 = Math.min(y1, clip.bottom);
        }
      }
      x0 = Math.max(x0, 0);
      y0 = Math.max(y0, 0);
      x1 = Math.min(x1, window.innerWidth);
      y1 = Math.min(y1, window.innerHeight);
      const area = rect.width * rect.height;
      const shownArea = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
      return { x0, y0, x1, y1, ratio: area > 0 ? shownArea / area : 0 };
    };

    interface LiveControl {
      el: Element;
      x0: number;
      y0: number;
      x1: number;
      y1: number;
    }

    const live: LiveControl[] = [];
    for (const el of Array.from(root.querySelectorAll(selector))) {
      const rect = el.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) continue;
      if (el.closest('[inert], [aria-hidden="true"]')) continue;
      if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) continue;
      const style = getComputedStyle(el);
      if (style.pointerEvents === 'none' || style.visibility !== 'visible') continue;

      let hidden = false;
      for (let node: Element | null = el; node && !hidden; node = node.parentElement) {
        if (getComputedStyle(node).display === 'none') {
          hidden = true;
          break;
        }
        const parent: HTMLElement | null = node.parentElement;
        if (
          parent?.tagName === 'DETAILS' &&
          !(parent as HTMLDetailsElement).open &&
          node !== parent.querySelector(':scope > summary')
        ) {
          hidden = true;
        }
      }
      if (hidden) continue;

      const box = visibleRect(el);
      if (box.ratio < 0.6) continue;
      live.push({ el, x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1 });
    }

    const crossed: ControlOverlap[] = [];
    const covered: ControlOcclusion[] = [];

    for (let i = 0; i < live.length; i += 1) {
      const a = live[i];
      for (let j = i + 1; j < live.length; j += 1) {
        const b = live[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        const width = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
        const height = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
        if (width > 1 && height > 1) {
          crossed.push({
            a: describeElement(a.el),
            b: describeElement(b.el),
            width: Math.round(width * 10) / 10,
            height: Math.round(height * 10) / 10,
          });
        }
      }

      const cx = (a.x0 + a.x1) / 2;
      const cy = (a.y0 + a.y1) / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || a.el.contains(hit)) continue;
      const labels = 'labels' in a.el ? (a.el as HTMLInputElement).labels : null;
      const hitOwnLabel =
        Boolean(hit.closest('label')?.contains(a.el)) ||
        Boolean(labels && Array.from(labels).some((label) => label.contains(hit)));
      if (hitOwnLabel) continue;
      covered.push({
        target: describeElement(a.el),
        coveredBy: describeElement(hit),
      });
    }

    return { count: live.length, crossed, covered };
  });
}

/**
 * 使用 Canvas 真实字形度量（ascent/descent）巡检目标容器内的单行文本是否被祖先 `overflow-y` 裁切。
 *
 * 失败边界：忽略刻意隐藏（`sr-only` / `clip-path`）、`line-clamp` 截断及多行折行文本；
 * 默认容忍 `1.5px` 亚像素/跨平台字体度量误差，超过即视为字形上下被切。
 */
export async function inspectInkClips(
  surface: Locator,
  maxAllowedLossPx = 1.5,
): Promise<InkClipReport> {
  return surface.evaluate((root, threshold): InkClipReport => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return { checked: 0, clipped: [] };

    const shortName = (el: Element): string =>
      el.id
        ? `#${el.id}`
        : el.tagName.toLowerCase() +
          (el.classList.length ? `.${Array.from(el.classList).join('.')}` : '');

    let checked = 0;
    const clipped: InkClipIssue[] = [];

    for (const el of Array.from(root.querySelectorAll('*'))) {
      const texts = Array.from(el.childNodes).filter(
        (node): node is Text =>
          node.nodeType === Node.TEXT_NODE && Boolean((node as Text).data.trim()),
      );
      if (!texts.length) continue;
      const style = getComputedStyle(el);
      if (style.visibility !== 'visible' || style.clipPath !== 'none') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) continue;

      let band: { top: number; bottom: number; by: Element } | null = null;
      let hidden = false;
      for (let anc: Element | null = el; anc && anc !== document.body; anc = anc.parentElement) {
        const s = getComputedStyle(anc);
        if (s.clipPath !== 'none' || s.display === 'none') {
          hidden = true;
          break;
        }
        const lineClamp = s.getPropertyValue('-webkit-line-clamp');
        if (lineClamp && lineClamp !== 'none') {
          hidden = true;
          break;
        }
        if (s.overflowY === 'auto' || s.overflowY === 'scroll') break;
        if (s.overflowY === 'visible') continue;
        if (anc.clientHeight < 4) {
          hidden = true;
          break;
        }
        const top = anc.getBoundingClientRect().top + (Number.parseFloat(s.borderTopWidth) || 0);
        const bottom = top + anc.clientHeight;
        if (!band) {
          band = { top, bottom, by: anc };
        } else {
          if (top > band.top) {
            band.top = top;
            band.by = anc;
          }
          if (bottom < band.bottom) {
            band.bottom = bottom;
          }
        }
      }
      if (!band || hidden) continue;

      ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      for (const textNode of texts) {
        const range = document.createRange();
        range.selectNodeContents(textNode);
        const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0);
        if (rects.length !== 1) continue;
        const words = textNode.data.trim();
        const metrics = ctx.measureText(words);
        const baseline = rects[0].top + metrics.fontBoundingBoxAscent;
        const lost = Math.max(
          band.top - (baseline - metrics.actualBoundingBoxAscent),
          baseline + metrics.actualBoundingBoxDescent - band.bottom,
        );
        checked += 1;
        if (lost > threshold) {
          clipped.push({
            where: shortName(el),
            clippedBy: shortName(band.by),
            words: words.slice(0, 32),
            lostPx: Math.round(lost * 10) / 10,
            fontSize: Number.parseFloat(style.fontSize) || 0,
          });
        }
      }
    }

    return { checked, clipped };
  }, maxAllowedLossPx);
}

/**
 * 巡检目标容器内单行按钮与标签页的文字是否垂直居中且未突破 padding 内容盒。
 *
 * 设计取舍：通过同字体、同高度的隐藏 flex 参照探针消除字体固有 ascent/descent 不对称，
 * 只报告控件自身高度与 padding 冲突导致的偏心或溢出。
 */
export async function inspectButtonAlignment(
  surface: Locator,
  maxOffsetPx = 2.5,
): Promise<ButtonAlignmentReport> {
  return surface.evaluate((root, offsetLimit): ButtonAlignmentReport => {
    const describe = (el: Element): string => {
      const parts: string[] = [];
      for (
        let node: Element | null = el;
        node && node !== document.body && parts.length < 4;
        node = node.parentElement
      ) {
        let label = node.tagName.toLowerCase();
        if (node.id) {
          parts.unshift(`${label}#${node.id}`);
          break;
        }
        const classes = Array.from(node.classList).slice(0, 2).join('.');
        if (classes) label += `.${classes}`;
        parts.unshift(label);
      }
      return parts.join(' > ');
    };

    const isShown = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return false;
      for (let node: Element | null = el; node; node = node.parentElement) {
        const cs = getComputedStyle(node);
        if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) {
          return false;
        }
      }
      return true;
    };

    let checked = 0;
    const misaligned: ButtonAlignmentIssue[] = [];

    for (const control of Array.from(root.querySelectorAll('button, [role=button], [role=tab]'))) {
      if (!isShown(control)) continue;
      const rect = control.getBoundingClientRect();
      if (rect.height > 44 || rect.height < 12) continue;

      const isVisuallyHidden = (el: Element): boolean => {
        for (let cur: Element | null = el; cur && cur !== control; cur = cur.parentElement) {
          if (cur.classList.contains('sr-only')) return true;
          const style = getComputedStyle(cur);
          if (style.clipPath !== 'none' || style.clip === 'rect(0px, 0px, 0px, 0px)') return true;
          const box = cur.getBoundingClientRect();
          if (box.width <= 1 && box.height <= 1 && style.overflow === 'hidden') return true;
        }
        return false;
      };

      const texts: Text[] = [];
      const walker = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const textNode = node as Text;
        if (!textNode.data.trim()) continue;
        const parent = textNode.parentElement;
        if (!parent) continue;
        if (parent.closest('svg, input, textarea, select, [aria-hidden="true"]')) continue;
        if (isVisuallyHidden(parent)) continue;
        if (parent.closest('button, [role=button], [role=tab]') !== control) continue;
        texts.push(textNode);
      }
      if (!texts.length) continue;

      const rects: DOMRect[] = [];
      for (const textNode of texts) {
        const range = document.createRange();
        range.selectNodeContents(textNode);
        for (const r of Array.from(range.getClientRects())) {
          if (r.width > 0 && r.height > 0) rects.push(r);
        }
      }
      if (!rects.length) continue;

      const top = Math.min(...rects.map((r) => r.top));
      const bottom = Math.max(...rects.map((r) => r.bottom));
      const wrapped = rects.some(
        (r) =>
          r.top > rects[0].top + rects[0].height / 2 ||
          r.bottom < rects[0].bottom - rects[0].height / 2,
      );
      if (wrapped) continue;
      if (top < rect.top - 1 && bottom > rect.bottom + 1) continue;

      const cs = getComputedStyle(control);
      const bt = Number.parseFloat(cs.borderTopWidth) || 0;
      const bb = Number.parseFloat(cs.borderBottomWidth) || 0;
      const pt = Number.parseFloat(cs.paddingTop) || 0;
      const pb = Number.parseFloat(cs.paddingBottom) || 0;
      const inTop = rect.top + bt;
      const inBottom = rect.bottom - bb;

      const fontEl = texts[0].parentElement;
      if (!fontEl) continue;
      const fs = getComputedStyle(fontEl);
      const probe = document.createElement('div');
      probe.style.cssText = `position:fixed;left:0;top:0;visibility:hidden;display:flex;align-items:center;padding:0;border:0;height:${inBottom - inTop}px;font:${fs.fontStyle} ${fs.fontWeight} ${fs.fontSize}/${fs.lineHeight} ${fs.fontFamily};letter-spacing:${fs.letterSpacing};white-space:nowrap`;
      const span = document.createElement('span');
      span.textContent = texts.map((n) => n.data).join('');
      probe.append(span);
      document.body.append(probe);
      let ref = 0;
      if (span.firstChild) {
        const pr = document.createRange();
        pr.selectNodeContents(span.firstChild);
        const pbBox = probe.getBoundingClientRect();
        const prs = Array.from(pr.getClientRects());
        if (prs.length) {
          const pTop = Math.min(...prs.map((x) => x.top));
          const pBot = Math.max(...prs.map((x) => x.bottom));
          ref = (pTop + pBot) / 2 - (pbBox.top + pbBox.bottom) / 2;
        }
      }
      probe.remove();

      const offsetPx = (top + bottom) / 2 - (inTop + inBottom) / 2 - ref;
      const overflowPx = Math.max(0, inTop + pt - top, bottom - (inBottom - pb));
      checked += 1;
      if (Math.abs(offsetPx) > offsetLimit || overflowPx > 1.5) {
        misaligned.push({
          where: describe(control),
          words: texts
            .map((n) => n.data.trim())
            .join(' ')
            .slice(0, 24),
          offsetPx: Math.round(offsetPx * 10) / 10,
          overflowPx: Math.round(overflowPx * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
        });
      }
    }

    return { checked, misaligned };
  }, maxOffsetPx);
}

/**
 * 测量一次运行时主题切换是否在同一帧内完成全页面着色，防止局部区域（侧栏/顶栏/卡片）滞后变色。
 *
 * 前置约束：需在禁用或无长过渡动画的状态下调用（`firstWindow` 默认已设 `reducedMotion: 'reduce'`）；
 * 通过页面内 `requestAnimationFrame` 连续采样 12 帧，不使用固定 `waitForTimeout`。
 */
export async function measureThemeSwitchFrames(
  page: Page,
  trigger: () => Promise<void>,
): Promise<ThemeSwitchFrameReport> {
  await page.evaluate(() => {
    const elements = Array.from(document.querySelectorAll('body, body *')).filter((el) => {
      const r = el.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.bottom > 0 &&
        r.top < window.innerHeight &&
        r.right > 0 &&
        r.left < window.innerWidth &&
        getComputedStyle(el).visibility !== 'hidden'
      );
    });
    const read = () =>
      elements.map((el) => {
        const c = getComputedStyle(el);
        return `${c.backgroundColor}|${c.color}|${c.borderTopColor}|${c.borderRightColor}`;
      });
    (
      window as unknown as {
        __kpblThemeProbe?: {
          elements: Element[];
          read: () => string[];
          base: string[];
          frames: string[][];
        };
      }
    ).__kpblThemeProbe = { elements, read, base: read(), frames: [] };
  });

  const sampling = page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const probe = (
          window as unknown as {
            __kpblThemeProbe?: { read: () => string[]; frames: string[][] };
          }
        ).__kpblThemeProbe;
        if (!probe) {
          resolve();
          return;
        }
        const tick = () => {
          probe.frames.push(probe.read());
          if (probe.frames.length < 12) {
            requestAnimationFrame(tick);
          } else {
            resolve();
          }
        };
        requestAnimationFrame(tick);
      }),
  );

  await trigger();
  await sampling;

  return page.evaluate((): ThemeSwitchFrameReport => {
    const holder = window as unknown as {
      __kpblThemeProbe?: {
        elements: Element[];
        read: () => string[];
        base: string[];
        frames: string[][];
      };
    };
    const probe = holder.__kpblThemeProbe;
    holder.__kpblThemeProbe = undefined;
    if (!probe) return { changedCount: 0, late: [] };

    const { elements, read, base, frames } = probe;
    const settled = read();
    const describe = (el: Element): string => {
      const parts: string[] = [];
      for (
        let node: Element | null = el;
        node && node !== document.body && parts.length < 4;
        node = node.parentElement
      ) {
        parts.unshift(
          node.id
            ? `#${node.id}`
            : node.tagName.toLowerCase() + (node.classList[0] ? `.${node.classList[0]}` : ''),
        );
      }
      return parts.join(' > ') || 'body';
    };

    const firstChangedFrame = frames.findIndex((snapshot) =>
      snapshot.some((value, index) => value !== base[index]),
    );
    const changedIndices = elements
      .map((_, index) => index)
      .filter(
        (index) =>
          settled[index] !== base[index] &&
          elements[index].isConnected &&
          elements[index].getAnimations().length === 0,
      );

    if (firstChangedFrame < 0) {
      return { changedCount: changedIndices.length, late: [] };
    }

    const firstSnapshot = frames[firstChangedFrame];
    const late: string[] = [];
    for (const index of changedIndices) {
      if (firstSnapshot[index] !== settled[index]) {
        late.push(`${describe(elements[index])}: ${firstSnapshot[index]} -> ${settled[index]}`);
      }
    }

    return { changedCount: changedIndices.length, late: late.slice(0, 12) };
  });
}
