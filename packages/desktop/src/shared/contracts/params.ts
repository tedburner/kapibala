import type { z } from 'zod';
import { PARAMS_CORE } from './params-core.js';
import { PARAMS_FEATURES } from './params-features.js';

/** 每个业务入口独立校验；不能通过通用 channel 调用未登记方法。 */
export const PARAMS = {
  ...PARAMS_CORE,
  ...PARAMS_FEATURES,
} as const;

export type Method = keyof typeof PARAMS;

export type Params<M extends Method> = z.infer<(typeof PARAMS)[M]>;
