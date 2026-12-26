import type { WireSchema } from './schema.js';
/** 所有未显式标记为可选的字段均为必填，拒绝未知键并保留字面量类型。 */
export const object = <
  const P extends Record<string, WireSchema>,
  const O extends readonly (keyof P & string)[] = readonly [],
>(
  properties: P,
  optional?: O,
) => ({
  type: 'object' as const,
  properties,
  required: Object.keys(properties).filter((key) => !optional?.includes(key)) as Exclude<
    keyof P,
    O[number]
  >[],
  additionalProperties: false as const,
});
