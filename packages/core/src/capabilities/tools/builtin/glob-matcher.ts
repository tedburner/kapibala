/**
 * 将简单路径 glob 模式预编译为大小写不敏感匹配函数，供 `glob` 与 `grep` 工具在目录遍历热循环中复用。
 *
 * 前置约束与设计取舍：
 * - 单趟正则替换同时完成特殊字符转义与通配符展开，避免 `(`, `+`, `[` 等字符构造出非法正则；
 * - 支持双星号目录段匹配零层或多层子目录（如递归匹配 `src/a.ts` 与 `src/sub/b.ts`）；
 * - 展开结果不含嵌套歧义回溯，规避长路径上的 ReDoS 风险。
 */
export function compileSimpleGlob(pattern: string): (str: string) => boolean {
  if (pattern === '*' || pattern === '**') return () => true;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]|\/\*\*\/|\*\*\/|\/\*\*|\*{1,2}/g, (match) => {
    if (match === '/**/') return '(?:/|/.+/)';
    if (match === '**/') return '(?:.+/)?';
    if (match === '/**') return '(?:/.*)?';
    if (match === '**') return '.*';
    if (match === '*') return '[^/]*';
    return `\\${match}`;
  });
  const regex = new RegExp(`^${escaped}$`, 'i');
  return (str: string) => regex.test(str);
}
