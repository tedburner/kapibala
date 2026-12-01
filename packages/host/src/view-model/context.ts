import type { ViewImageAttachment } from './types.js';

/**
 * 右侧工作台「上下文」Tab 与 `/context` 共用的零 Node 依赖浏览器安全展示模型。
 *
 * 约束：本文件属于 `@kiturone/kapibala-host/view-model`，严禁引入任何 `node:*` 模块或可变句柄；
 * 所有路径、工具入参与消息预览均须在宿主 `ContextInspector` 侧完成相对化、脱敏与长度截断后再填入。
 */

/** 8 维上下文 Token 构成固定枚举顺序（环形图、窗口堆叠条与分类浏览器同源遵循此顺序）。 */
export const VIEW_CONTEXT_CATEGORY_ORDER = Object.freeze([
  'system',
  'tools',
  'injections',
  'skills',
  'user',
  'thinking',
  'assistant',
  'toolResults',
] as const);

/** 8 维上下文 Token 构成分类键。 */
export type ViewContextCategoryKey = (typeof VIEW_CONTEXT_CATEGORY_ORDER)[number];

/** 单一上下文分类的估算 Token、占当前总占用比例及条目数量。 */
export interface ViewContextCategorySummary {
  readonly key: ViewContextCategoryKey;
  readonly tokens: number;
  readonly ratio: number;
  readonly itemCount: number;
}

/** 当前暴露给模型的单个工具定义 Schema 体积与来源标签。 */
export interface ViewContextToolSchemaItem {
  readonly name: string;
  /** 来源标识：`'builtin'` | `'mcp:<server>'` | `'plugin'`。 */
  readonly source: string;
  readonly tokens: number;
  readonly descriptionPreview: string;
}

/** 编队账本中单个子代理（临时 `ephemeral` 或保留委派 `detached`）的用量与费用快照。 */
export interface ViewFleetSubagentItem {
  readonly agentId: string;
  /** 仅保留型 `detached` 委派子会话存在可跳转的 `sessionId`。 */
  readonly sessionId?: string;
  readonly label: string;
  readonly role: string;
  readonly kind: 'ephemeral' | 'detached';
  readonly status: string;
  readonly tokens: number;
  readonly costFormatted: string;
  readonly costsByCurrency?: Partial<Record<'CNY' | 'USD', number>>;
}

/** 父会话与全部派生子代理汇总的编队（Fleet）Token 与多币种账本视图。 */
export interface ViewFleetUsage {
  readonly currentAgent: {
    readonly tokens: number;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly cachedTokens: number;
    readonly cacheCreationTokens: number;
    /** 缓存读取命中率（0..1，按 `cachedTokens / promptTokens` 计算）。 */
    readonly cachedRatio: number;
    readonly costFormatted: string;
    readonly costsByCurrency?: Partial<Record<'CNY' | 'USD', number>>;
    readonly costAvailable: boolean;
  };
  readonly subagents: readonly ViewFleetSubagentItem[];
  readonly totalTokens: number;
  readonly totalCostFormatted: string;
  readonly totalCostsByCurrency?: Partial<Record<'CNY' | 'USD', number>>;
  readonly costAvailable: boolean;
}

/** 会话最近运行或累计耗时拆解（等待首字 / 思考 / 正文输出 / 工具执行）与生成吞吐率。 */
export interface ViewContextTimingStats {
  readonly waitDurationMs: number;
  readonly thinkingDurationMs: number;
  readonly generationDurationMs: number;
  readonly toolDurationMs: number;
  readonly totalDurationMs: number;
  readonly throughputTokPerSec: number | null;
}

/** 上下文趋势图单个采样点（按请求步或按用户轮次聚合，支持全量与比前步增量切换）。 */
export interface ViewContextTrendPoint {
  readonly index: number;
  readonly kind: 'step' | 'turn';
  readonly label: string;
  readonly totalTokens: number;
  readonly deltaTokens: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens: number;
  readonly flags: readonly ('injection' | 'compaction' | 'prune' | 'modelSwitch')[];
}

/** 上下文构成浏览器单条明细项（支持分类折叠模式与 DNA 逆序时间流模式）。 */
export interface ViewContextBrowserItem {
  readonly id: string;
  /** 在请求上下文中的先后序号（DNA 模式按倒序展示最新注入在最上方）。 */
  readonly sequence: number;
  readonly category: ViewContextCategoryKey;
  readonly title: string;
  readonly subtitle?: string;
  readonly sourceTag?: string;
  readonly tokens: number;
  readonly shareRatio: number;
  readonly pruned?: boolean;
  readonly isNewInLatestTurn?: boolean;
  readonly preview: string;
  /** 若该条目为多模态图片附件，携带轻量内容寻址元数据供右侧看板点击预览。 */
  readonly attachment?: ViewImageAttachment;
}

/** `context/inspect` 与桌面 `session.contextInspect` 返回的完整上下文探针只读视图。 */
export interface ViewContextInspection {
  readonly sessionId: string;
  readonly isExternal: boolean;
  readonly externalNote?: string;
  readonly modelId: string;
  readonly modelLabel: string;
  readonly providerFamily: string;
  readonly supportsVision: boolean;
  readonly contextWindowTokens: number;
  readonly compactionThresholdTokens: number;
  readonly usedTokens: number;
  readonly usageRatio: number;
  readonly turnCount: number;
  readonly stepCount: number;
  readonly skillLoadCount: number;
  readonly modelReplyCount: number;
  readonly eventsSummary: {
    readonly injections: number;
    readonly compactions: number;
    readonly prunes: number;
    readonly modelSwitches: number;
  };
  readonly ioSummary: {
    readonly userPrompts: number;
    readonly fileReads: number;
    readonly fileWrites: number;
    readonly shellCommands: number;
    readonly toolCalls: number;
  };
  readonly fleet: ViewFleetUsage;
  readonly categories: readonly ViewContextCategorySummary[];
  readonly toolSchemas: readonly ViewContextToolSchemaItem[];
  readonly timing: ViewContextTimingStats;
  readonly stepTrends: readonly ViewContextTrendPoint[];
  readonly turnTrends: readonly ViewContextTrendPoint[];
  readonly browserItems: readonly ViewContextBrowserItem[];
}
