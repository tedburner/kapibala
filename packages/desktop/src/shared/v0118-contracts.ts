/**
 * @fileoverview v0.1.18 增量桌面宿主 RPC 与内嵌 CDP 浏览器契约（独立模块，控制 `contracts.ts` 体积）。
 */

import { z } from 'zod';
import type {
  BrowserBounds,
  BrowserDiagnosticsSnapshot,
  BrowserStateSnapshot,
  BrowserViewportPreset,
} from './cdp-browser.js';
import type { PickedPreviewElement } from './preview-picker.js';

const id = z.string().min(1).max(128);
const session = z.object({ workspaceId: id, sessionId: id }).strict();

/** 单个会话的 GTD 稀疏账本条目契约。 */
export const gtdLedgerEntrySchema = z
  .object({
    settledAt: z.number().finite().positive().optional(),
    viewedAt: z.number().finite().positive().optional(),
    snoozeUntil: z.number().finite().positive().optional(),
  })
  .strict();

/** GTD 账本完整快照契约。 */
export const gtdLedgerSnapshotSchema = z
  .object({
    version: z.literal(1),
    sessions: z.record(z.string(), gtdLedgerEntrySchema),
  })
  .strict();

/** 浏览器视口预设 Schema。 */
export const browserViewportSchema = z.enum(['responsive', 'desktop', 'tablet', 'mobile']);

/** 浏览器原生视图几何坐标 Schema。 */
export const browserBoundsSchema = z
  .object({
    x: z.number().finite().min(0).max(16_384),
    y: z.number().finite().min(0).max(16_384),
    width: z.number().finite().min(0).max(16_384),
    height: z.number().finite().min(0).max(16_384),
    visible: z.boolean(),
  })
  .strict();

/** v0.1.18 新增宿主 RPC 参数 Schema 集合。 */
export const V0118_PARAM_SCHEMAS = {
  'run.steer': session.extend({ input: z.string().min(1).max(8_192) }).strict(),
  'gtd.getState': z.object({}).strict(),
  'gtd.patch': z
    .object({
      sessionId: z.string().min(1).max(256),
      settledAt: z.number().finite().positive().nullable().optional(),
      viewedAt: z.number().finite().positive().nullable().optional(),
      snoozeUntil: z.number().finite().positive().nullable().optional(),
    })
    .strict(),
  'settings.getAutoReview': z.object({}).strict(),
  'settings.setAutoReview': z
    .object({
      enabled: z.boolean(),
      advisorModelId: z.string().min(1).max(128).nullable().optional(),
    })
    .strict(),
} as const;

/** v0.1.18 新增宿主 RPC 结果 Schema 集合。 */
export const V0118_RESULT_SCHEMAS = {
  'run.steer': z.object({ accepted: z.boolean() }).strict(),
  'gtd.getState': gtdLedgerSnapshotSchema,
  'gtd.patch': z.object({ entry: gtdLedgerEntrySchema.nullable() }).strict(),
  'settings.getAutoReview': z
    .object({
      enabled: z.boolean(),
      advisorModelId: z.string().nullable(),
    })
    .strict(),
  'settings.setAutoReview': z
    .object({
      enabled: z.boolean(),
      advisorModelId: z.string().nullable(),
    })
    .strict(),
} as const;

/** v0.1.18 Preload 扩展 API 契约（GTD 持久化、Steer、Auto-Review 与内嵌 CDP 浏览器）。 */
export interface V0118DesktopApiExtension {
  readonly gtd?: {
    getState(): Promise<z.infer<(typeof V0118_RESULT_SCHEMAS)['gtd.getState']>>;
    patch(
      params: z.infer<(typeof V0118_PARAM_SCHEMAS)['gtd.patch']>,
    ): Promise<z.infer<(typeof V0118_RESULT_SCHEMAS)['gtd.patch']>>;
  };
  readonly steer?: {
    send(
      params: z.infer<(typeof V0118_PARAM_SCHEMAS)['run.steer']>,
    ): Promise<z.infer<(typeof V0118_RESULT_SCHEMAS)['run.steer']>>;
  };
  readonly autoReview?: {
    getConfig(): Promise<z.infer<(typeof V0118_RESULT_SCHEMAS)['settings.getAutoReview']>>;
    setConfig(
      params: z.infer<(typeof V0118_PARAM_SCHEMAS)['settings.setAutoReview']>,
    ): Promise<z.infer<(typeof V0118_RESULT_SCHEMAS)['settings.setAutoReview']>>;
  };
  readonly browser?: {
    open(params: {
      readonly url: string;
      readonly bounds?: BrowserBounds;
    }): Promise<BrowserStateSnapshot>;
    navigate(params: { readonly url: string }): Promise<BrowserStateSnapshot>;
    reload(): Promise<BrowserStateSnapshot>;
    goBack(): Promise<BrowserStateSnapshot>;
    goForward(): Promise<BrowserStateSnapshot>;
    setBounds(bounds: BrowserBounds): Promise<void>;
    setViewport(viewport: BrowserViewportPreset): Promise<BrowserStateSnapshot>;
    captureScreenshot(): Promise<{
      readonly dataUrl: string;
      readonly width: number;
      readonly height: number;
    } | null>;
    pickElement(): Promise<PickedPreviewElement | null>;
    cancelPickElement(): Promise<void>;
    getState(): Promise<BrowserStateSnapshot>;
    getDiagnostics(): Promise<BrowserDiagnosticsSnapshot>;
    clearDiagnostics(): Promise<void>;
    close(): Promise<void>;
    onStateChanged(listener: (state: BrowserStateSnapshot) => void): () => void;
    onDiagnosticsChanged(listener: (diagnostics: BrowserDiagnosticsSnapshot) => void): () => void;
  };
}
