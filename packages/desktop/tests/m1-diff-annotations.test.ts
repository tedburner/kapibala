import { describe, expect, it } from 'vitest';
import {
  formatAnnotationsForComposer,
  useDiffAnnotationStore,
} from '../src/renderer/stores/diff-annotation-store.js';

describe('M1 · Diff 行级批注 Store 与序列化', () => {
  it('按会话隔离增删改查并按文件路径与行号排序生成审阅块', () => {
    const store = useDiffAnnotationStore.getState();
    store.clearSessionAnnotations('s1');
    store.clearSessionAnnotations('s2');

    store.addAnnotation({
      sessionKey: 's1',
      filePath: 'src/b.ts',
      side: 'new',
      startLine: 20,
      endLine: 20,
      codeSnippet: 'const b = 2;',
      comment: '改为常量枚举',
    });
    const a1 = store.addAnnotation({
      sessionKey: 's1',
      filePath: 'src/a.ts',
      side: 'old',
      startLine: 10,
      endLine: 12,
      codeSnippet: 'const a = 1;',
      comment: '保留空值守卫',
    });
    store.addAnnotation({
      sessionKey: 's2',
      filePath: 'src/c.ts',
      side: 'new',
      startLine: 5,
      endLine: 5,
      codeSnippet: 'const c = 3;',
      comment: '其他会话',
    });

    const list = useDiffAnnotationStore.getState().bySession.s1 ?? [];
    expect(list).toHaveLength(2);
    const formatted = formatAnnotationsForComposer(list);
    expect(formatted.truncated).toBe(false);
    expect(formatted.text.indexOf('src/a.ts')).toBeLessThan(formatted.text.indexOf('src/b.ts'));
    expect(formatted.text).toContain('L10-L12');
    expect(formatted.text).toContain('保留空值守卫');

    const capped = formatAnnotationsForComposer(list, 180);
    expect(capped.truncated).toBe(true);
    expect(capped.includedIds).toEqual([a1.id]);
    expect(new TextEncoder().encode(capped.text).byteLength).toBeLessThanOrEqual(180);

    store.removeAnnotation('s1', a1.id);
    expect(useDiffAnnotationStore.getState().bySession.s1).toHaveLength(1);
    store.clearSessionAnnotations('s1');
    store.clearSessionAnnotations('s2');
  });
});
