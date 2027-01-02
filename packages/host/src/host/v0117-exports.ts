/**
 * @fileoverview v0.1.17 宿主层聚合门面与显式具名类型转发（避免膨胀 `internal.ts` 行数）。
 */

import {
  HostBrowserService,
  createHostBrowserTools,
  isLoopbackBrowserTarget,
} from './browser/index.js';
import { GtdLedgerService, MAX_GTD_LEDGER_ENTRIES } from './gtd/index.js';
import { HostAutoReviewService } from './security/index.js';

export type {
  HostBrowserBridge,
  HostBrowserDiagnostics,
  HostBrowserInteractAction,
  HostBrowserState,
} from './browser/index.js';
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

export { BoardsStore } from './boards/store.js';
export {
  TeamRuntime,
  createDefaultTeamRuntimeExecutors,
  createTeamChatModelExecutor,
  createTeamTriageModelRouter,
} from './teams/index.js';

/** v0.1.17/v0.1.18 宿主扩展能力统一门面（GTD 账本、Auto-Review 守卫与受控 CDP 浏览器桥接）。 */
export const v0117HostApi = {
  GtdLedgerService,
  MAX_GTD_LEDGER_ENTRIES,
  HostAutoReviewService,
  HostBrowserService,
  createHostBrowserTools,
  isLoopbackBrowserTarget,
} as const;
