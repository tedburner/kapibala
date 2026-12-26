/**
 * @fileoverview v0.1.17 宿主层聚合门面与显式具名类型转发（避免膨胀 `internal.ts` 行数）。
 */

import { GtdLedgerService, MAX_GTD_LEDGER_ENTRIES } from './gtd/index.js';
import { HostAutoReviewService } from './security/index.js';

export type {
  HostGtdLedgerEntry,
  HostGtdLedgerPatch,
  HostGtdLedgerSnapshot,
} from './gtd/index.js';
export type {
  HostAutoReviewEvaluateInput,
  HostAutoReviewResult,
  HostAutoReviewServiceOptions,
} from './security/index.js';

/** v0.1.17 GTD 稀疏账本与两层式 Auto-Review 守卫统一门面。 */
export const v0117HostApi = {
  GtdLedgerService,
  MAX_GTD_LEDGER_ENTRIES,
  HostAutoReviewService,
} as const;
