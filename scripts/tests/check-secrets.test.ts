import { describe, expect, it } from 'vitest';
import { isPlaceholder, scanContent } from '../check-secrets.js';

describe('scripts/check-secrets placeholder matching', () => {
  it('does NOT whitelist real API keys that contain sk-test as a substring or prefix', () => {
    // 夹具按片段拼接，避免 check-secrets 扫描本文件时把这些伪 Key 当成真实凭据；
    // 运行时拼出的完整串仍覆盖「含 sk-test 片段不得放行」的判定。
    const embedded = 'sk-proj-abc123sk-' + 'test999888777666555';
    const prefixedHighEntropy = 'sk-test-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
    const anthropicWithTest = 'sk-ant-api03-sk-' + 'test-realkey1234567890';

    expect(isPlaceholder(embedded)).toBe(false);
    expect(isPlaceholder(prefixedHighEntropy)).toBe(false);
    expect(isPlaceholder(anthropicWithTest)).toBe(false);

    const violations = scanContent(
      'sample.ts',
      `const a = "${embedded}";\nconst b = "${prefixedHighEntropy}";\nconst c = "${anthropicWithTest}";\n`,
    );
    expect(violations).toHaveLength(3);
    expect(violations.map((v) => v.line)).toEqual([1, 2, 3]);
    expect(violations[2]?.name).toBe('Anthropic API Key');
  });

  it('continues to allow exact documentation placeholders and repeated mask tokens', () => {
    expect(isPlaceholder('sk-test')).toBe(true);
    expect(isPlaceholder('sk-placeholder')).toBe(true);
    expect(isPlaceholder('sk-***')).toBe(true);
    expect(isPlaceholder('sk-********************')).toBe(true);
    expect(isPlaceholder('sk-xxxxxxxx')).toBe(true);
    expect(isPlaceholder('sk-panel-and-composer-status')).toBe(true);

    const violations = scanContent(
      'docs.md',
      'Example: sk-xxxxxxxxxxxxxxxxxxxxxxxx and sk-panel-and-composer-status\n',
    );
    expect(violations).toHaveLength(0);
  });
});
