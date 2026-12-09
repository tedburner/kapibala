/**
 * 对对象 key 确定性排序并直接拼接 JSON 字符串，保证摘要、工具 schema 与 fingerprint 不受插入顺序影响。
 *
 * 设计取舍：
 * - 采用码元序（`<` / `>`）替代 `localeCompare`，避免跨区域设置差异与高昂 Intl 排序开销；
 * - 直接遍历输出字符串而不经 `Object.fromEntries` 递归深拷贝整棵对象树，显著降低热路径分配。
 */
export function stableSerialize(value: unknown): string {
  const serialize = (raw: unknown): string | undefined => {
    if (raw === null) return 'null';
    const type = typeof raw;
    if (type === 'string' || type === 'boolean') return JSON.stringify(raw);
    if (type === 'number') return Number.isFinite(raw) ? String(raw) : 'null';
    if (type !== 'object') return undefined;

    const candidate = raw as { toJSON?: unknown };
    const v = typeof candidate.toJSON === 'function' ? candidate.toJSON() : raw;
    if (v === null) return 'null';
    const vType = typeof v;
    if (vType === 'string' || vType === 'boolean') return JSON.stringify(v);
    if (vType === 'number') return Number.isFinite(v) ? String(v) : 'null';
    if (vType !== 'object') return undefined;

    if (Array.isArray(v)) {
      let out = '[';
      for (let i = 0; i < v.length; i++) {
        if (i > 0) out += ',';
        out += serialize(v[i]) ?? 'null';
      }
      return `${out}]`;
    }

    const record = v as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    let out = '{';
    let first = true;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const serialized = serialize(record[key]);
      if (serialized === undefined) continue;
      if (!first) out += ',';
      first = false;
      out += `${JSON.stringify(key)}:${serialized}`;
    }
    return `${out}}`;
  };
  return serialize(value) as string;
}
