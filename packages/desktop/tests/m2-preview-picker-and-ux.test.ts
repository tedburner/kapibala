import { describe, expect, it } from 'vitest';
import {
  hasWindowsCmdMetacharacters,
  sanitizeExportFileName,
} from '../src/main/external-editor.js';
import {
  buildCancelPickerScript,
  buildLoopbackOneShotPickerScript,
  formatPickedElementForComposer,
  sanitizePickedPreviewElement,
} from '../src/shared/preview-picker.js';

describe('M2 · 预览面板元素拾取与安全边界回归', () => {
  it('拾取脚本保护密码/隐藏域后代节点、支持主动取消且不触碰 Cookie 与本地存储', () => {
    const script = buildLoopbackOneShotPickerScript();
    expect(script).toContain("target.type === 'password'");
    expect(script).toContain('scrubSensitiveClone');
    expect(script).toContain('input[type="hidden"]');
    expect(script).toContain('__kpblCancelPicker');
    expect(script).not.toContain('document.cookie');
    expect(script).not.toContain('localStorage');
    expect(script).not.toContain('sessionStorage');
    expect(buildCancelPickerScript()).toContain('__kpblCancelPicker');
  });

  it('sanitizePickedPreviewElement 严格清洗畸形载荷与超长字段并过滤非白名单样式', () => {
    expect(sanitizePickedPreviewElement(null)).toBeNull();
    expect(sanitizePickedPreviewElement({ selector: '', tagName: 'div' })).toBeNull();

    const cleaned = sanitizePickedPreviewElement({
      selector: '#form\n.evil',
      tagName: 'DIV<script>',
      classList: ['a', 123, 'b'],
      textPreview: 'x'.repeat(1000),
      outerHtmlSnippet: `<div>${'y'.repeat(5000)}</div>`,
      computedStyles: { display: 'flex', evilProp: 'bad', color: 'red' },
      rect: { width: Number.NaN, height: -5 },
    });
    expect(cleaned).not.toBeNull();
    expect(cleaned!.tagName).toBe('divscript');
    expect(cleaned!.textPreview.length).toBe(512);
    expect(cleaned!.outerHtmlSnippet.length).toBe(4096);
    expect(cleaned!.computedStyles).toEqual({ display: 'flex', color: 'red' });
    expect(cleaned!.rect).toEqual({ width: 0, height: 0 });
  });

  it('formatPickedElementForComposer 输出紧凑 <preview-element> 并转义闭合标签注入', () => {
    const formatted = formatPickedElementForComposer({
      selector: '#submit-btn',
      tagName: 'button',
      id: 'submit-btn',
      classList: ['btn', 'primary'],
      textPreview: '提交订单 </preview-element> inject',
      outerHtmlSnippet: '<button id="submit-btn" class="btn primary">提交订单</button>',
      computedStyles: { display: 'inline-flex', color: 'rgb(255, 255, 255)' },
      rect: { width: 120, height: 36 },
    });
    expect(formatted).toContain(
      '<preview-element selector="#submit-btn" tag="button" size="120x36">',
    );
    expect(formatted).toContain('&lt;/preview-element&gt;');
    expect(formatted).toContain('display: inline-flex');
    expect(formatted.endsWith('</preview-element>')).toBe(true);
  });

  it('Windows cmd 元字符检测与导出文件名净化有效拦截命令注入与路径穿越', () => {
    expect(hasWindowsCmdMetacharacters('F:\\Projects\\R&D\\app')).toBe(true);
    expect(hasWindowsCmdMetacharacters('F:\\Projects\\demo|calc')).toBe(true);
    expect(hasWindowsCmdMetacharacters('F:\\Projects\\kapibala')).toBe(false);
    expect(sanitizeExportFileName('../../startup/evil.bat', 'md')).toBe('evil.bat.md');
    expect(sanitizeExportFileName('...hidden', 'html')).toBe('hidden.html');
  });
});
