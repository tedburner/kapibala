/**
 * @fileoverview v0.1.18 增量桌面宿主 RPC 与内嵌 CDP 浏览器契约（独立模块，控制 `contracts.ts` 体积）。
 */

import { z } from 'zod';
import type {
  BrowserBounds,
  BrowserDiagnosticsSnapshot,
  BrowserStateSnapshot,
  BrowserViewportPreset,
} from '../cdp-browser.js';
import type { PickedPreviewElement } from '../preview-picker.js';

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

/**
 * 将渲染层 `sessionKey`（`native:<workspaceId>:<conversationId>` 或裸 `sessionId`）
 * 规范化为宿主 `run.steer` 所需的 `{ workspaceId, sessionId }`；外部代理会话返回 `null`。
 */
export function resolveSteerTarget(
  workspaceId: string | null | undefined,
  sessionKey: string | null | undefined,
): { readonly workspaceId: string; readonly sessionId: string } | null {
  if (!sessionKey || sessionKey.startsWith('external:')) return null;
  if (sessionKey.startsWith('native:')) {
    const rest = sessionKey.slice('native:'.length);
    const sep = rest.indexOf(':');
    if (sep <= 0 || sep >= rest.length - 1) return null;
    return { workspaceId: rest.slice(0, sep), sessionId: rest.slice(sep + 1) };
  }
  if (!workspaceId) return null;
  return { workspaceId, sessionId: sessionKey };
}

/** v0.1.18 新增宿主 RPC 参数 Schema 集合。 */
export const V0118_PARAM_SCHEMAS = {
  'split.read': z.object({ workspaceId: id, conversationId: id, subscriptionId: id }).strict(),
  'split.release': z.object({ subscriptionId: id }).strict(),
  'browser.bind': z
    .object({ owner: id, sessionKey: z.string().max(512), active: z.boolean() })
    .strict(),
  'browser.execute': z
    .object({
      owner: id,
      action: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('snapshot') }).strict(),
        z.object({ kind: z.literal('diagnostics') }).strict(),
        z.object({ kind: z.literal('screenshot') }).strict(),
        z.object({ kind: z.literal('navigate'), url: z.string().min(1).max(2048) }).strict(),
        z
          .object({
            kind: z.literal('interact'),
            input: z
              .object({
                kind: z.enum(['click', 'fill', 'press']),
                selector: z.string().min(1).max(512),
                value: z.string().max(4096).optional(),
              })
              .strict(),
          })
          .strict(),
      ]),
    })
    .strict(),
  'run.steer': session
    .extend({ runId: id, messageId: id, input: z.string().min(1).max(8_192) })
    .strict(),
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
  'split.read': z.object({ rows: z.array(z.string()).nullable() }).strict(),
  'split.release': z.object({}).strict(),
  'browser.bind': z.object({}).strict(),
  'browser.execute': z
    .object({
      state: z
        .object({
          open: z.boolean(),
          url: z.string(),
          title: z.string(),
          errorCount: z.number(),
          warningCount: z.number(),
          networkErrorCount: z.number(),
        })
        .optional(),
      diagnostics: z
        .object({
          console: z.array(
            z.object({
              level: z.enum(['log', 'info', 'warn', 'error', 'debug']),
              text: z.string(),
              timestamp: z.number(),
            }),
          ),
          network: z.array(
            z.object({
              method: z.string(),
              url: z.string(),
              status: z.number().optional(),
              ok: z.boolean(),
              durationMs: z.number().optional(),
              errorText: z.string().optional(),
            }),
          ),
        })
        .optional(),
      shot: z
        .object({ dataUrl: z.string().max(960000), width: z.number(), height: z.number() })
        .nullable()
        .optional(),
      interaction: z.object({ ok: z.boolean(), summary: z.string() }).optional(),
    })
    .strict(),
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
  readonly split?: {
    read(
      params: z.infer<(typeof V0118_PARAM_SCHEMAS)['split.read']>,
    ): Promise<{ rows: string[] | null }>;
    release(subscriptionId: string): Promise<unknown>;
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
      readonly sessionKey?: string;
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

/** 分屏与审批旁路通知只携带受控摘要，独立于主会话订阅。 */
export const V0118_NOTIFICATIONS = [
  z.object({ type: z.literal('split.changed'), subscriptionId: id }).strict(),
  z
    .object({
      type: z.literal('approval.reviewed'),
      workspaceId: id,
      sessionId: id,
      conversationId: id,
      callId: z.string().max(512),
      decision: z.enum(['allow', 'deny']),
      layer: z.enum(['floor', 'judge']),
      rule: id,
    })
    .strict(),
] as const;
