import { ModelError } from '../errors/index.js';
import type { Usage } from '../types/index.js';
import type { ModelProvider } from './index.js';

/** 逻辑模型角色：default 为回退绑定，planning / execution / fast 是主任务可选场景，summary 仅用于独立的上下文压缩。 */
export type ModelRole = 'default' | 'planning' | 'execution' | 'summary' | 'fast';
/** 主任务可显式选择的场景；summary 只用于独立的上下文压缩。 */
export type PrimaryModelRole = Exclude<ModelRole, 'summary'>;
/** wire 协议族；决定适配器实现、私有状态格式与错误解析方式。 */
export type ModelProtocol = 'openai-compatible' | 'anthropic' | 'openai-responses';

/** 模型计费币种：国产直连厂商用 CNY，海外厂商与本地零单价端点用 USD，跨币种账本独立累加不硬乘汇率。 */
export type PricingCurrency = 'CNY' | 'USD';

/**
 * 模型百万 Token 挂牌单价（纯展示与本地分币种账本换算元数据，不参与协议绑定校验）。
 *
 * 约束：全部费率均为非负有限数（单位：`currency / 1M tokens`）；`cacheReadPerMillion` /
 * `cacheWritePerMillion` 缺省时回退 `inputPerMillion`，换算前必须先从 `promptTokens` 扣除缓存读/写份额避免双重计费。
 */
export interface ModelPricing {
  readonly currency: PricingCurrency;
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly cacheReadPerMillion?: number;
  readonly cacheWritePerMillion?: number;
}

/**
 * 单次模型请求费用换算结果。
 *
 * 约束：仅当网关回报 `reportedCostUsd` 或模型配置了合法 `ModelPricing`（含本地 `$0`）时 `available: true`；
 * 未配置单价的自定义模型返回 `{ available: false }`，禁止静默把缺失单价伪装成免费 `$0`。
 */
export type UsageCostResult =
  | {
      readonly available: true;
      readonly currency: PricingCurrency;
      readonly cost: number;
      readonly costMicros: number;
    }
  | {
      readonly available: false;
    };

/**
 * 按跨协议零双重计费公式换算单次模型请求费用。
 *
 * 前置约束与边界：
 * - 三套内置 Provider 的 `usage.promptTokens` 均为总输入 Token（已含缓存读取与缓存新建部分），
 *   必须先扣除 `cachedPromptTokens` 与 `cacheCreationTokens` 再乘以未命中输入单价 `inputPerMillion`；
 * - 若 `usage.reportedCostUsd` 为非负有限数，直接信任网关实收美元账单而跳过本地单价换算；
 * - 本地零单价模型（如 Ollama 各项费率全为 `0`）返回 `{ available: true, currency: 'USD', cost: 0, costMicros: 0 }`。
 */
export function calculateUsageCost(usage: Usage, pricing?: ModelPricing): UsageCostResult {
  if (
    usage.reportedCostUsd !== undefined &&
    Number.isFinite(usage.reportedCostUsd) &&
    usage.reportedCostUsd >= 0
  ) {
    return {
      available: true,
      currency: 'USD',
      cost: usage.reportedCostUsd,
      costMicros: Math.round(usage.reportedCostUsd * 1_000_000),
    };
  }
  if (!pricing) {
    return { available: false };
  }
  const cachedRead = Math.max(0, usage.cachedPromptTokens ?? 0);
  const cacheWrite = Math.max(0, usage.cacheCreationTokens ?? 0);
  const uncachedInput = Math.max(0, usage.promptTokens - cachedRead - cacheWrite);
  const completion = Math.max(0, usage.completionTokens);
  const readRate = pricing.cacheReadPerMillion ?? pricing.inputPerMillion;
  const writeRate = pricing.cacheWritePerMillion ?? pricing.inputPerMillion;
  const rawMicros =
    uncachedInput * pricing.inputPerMillion +
    cachedRead * readRate +
    cacheWrite * writeRate +
    completion * pricing.outputPerMillion;
  return {
    available: true,
    currency: pricing.currency,
    cost: rawMicros / 1_000_000,
    costMicros: Math.round(rawMicros),
  };
}

function formatSingleCurrency(symbol: string, amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return `${symbol}0.00`;
  if (amount < 0.0001) return `<${symbol}0.0001`;
  if (amount < 1) {
    return `${symbol}${Number(amount.toFixed(4)).toString()}`;
  }
  return `${symbol}${amount.toFixed(2)}`;
}

/**
 * 将分币种累计账本格式化为紧凑人类可读字符串（如 `'¥0.042 + $0.08'`）。
 *
 * 约束：CNY 与 USD 分桶独立展示、不乘固定汇率；
 * - 当 `costAvailable === false` 且存在已知币种小计时，附加 `+ ${unavailableLabel}` 明确标注账本含未定价用量，防止将已知小计误示为全量合计；
 * - 无任何可用单价记录且 `costAvailable === false` 时返回 `unavailableLabel`。
 */
export function formatCurrencyLedger(
  costsByCurrency: Partial<Record<PricingCurrency, number>> | undefined,
  costAvailable = true,
  unavailableLabel = '未配置单价',
): string {
  const entries: string[] = [];
  if (costsByCurrency?.CNY !== undefined) {
    entries.push(formatSingleCurrency('¥', costsByCurrency.CNY));
  }
  if (costsByCurrency?.USD !== undefined) {
    entries.push(formatSingleCurrency('$', costsByCurrency.USD));
  }
  if (entries.length > 0) {
    return costAvailable ? entries.join(' + ') : `${entries.join(' + ')} + ${unavailableLabel}`;
  }
  return costAvailable ? '$0.00' : unavailableLabel;
}

/** 兼容 Chat 端点的显式参数/完成能力；缺省保持既有参数并要求完整 DONE。 */
export interface ChatCapabilities {
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  supportsStreamingUsage?: boolean;
  supportsTemperature?: boolean;
  requiresDone?: boolean;
  replayReasoningContent?: boolean;
}

/** 配置侧窗口值：正整数 Token 数，或十进制 K / M 简写（如 '200K'）；解析规则见 resolveContextWindow。 */
export type ContextWindowValue = number | `${number}${'K' | 'k' | 'M' | 'm'}`;

/** 解析后的窗口；estimated 为 true 时数值来自默认估算，不能当作模型的精确保证。 */
export interface ResolvedContextWindow {
  tokens: number;
  /** true 表示模型未声明窗口，当前值来自 Kapibala 的默认估算。 */
  estimated: boolean;
}

/**
 * 模型未声明 contextWindow 时的统一默认窗口估算值。
 *
 * 预算推导（createContextBudget）与用量展示（computeContextUsage）必须共用本常量，
 * 不允许各自再设回退值 —— 否则会出现「展示按一个窗口、压缩按另一个窗口」的静默分叉。
 * 取 256K 是现代主流窗口的保守下限：留空用户的真实窗口若更小，要到 Provider 侧报错才暴露。
 */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 256_000;

/**
 * 将模型上下文窗口统一解析为整数 Token 数。
 *
 * 配置允许直接填写整数，或使用十进制 K/M 简写；未填写时返回默认 256K，并标记为估算值。
 */
export function resolveContextWindow(value?: ContextWindowValue): ResolvedContextWindow {
  if (value === undefined) {
    return { tokens: DEFAULT_CONTEXT_WINDOW_TOKENS, estimated: true };
  }

  let tokens: number;
  if (typeof value === 'number') {
    tokens = value;
  } else {
    const match = /^([0-9]+(?:\.[0-9]+)?)([km])$/i.exec(value.trim());
    const unit = match?.[2]?.toLowerCase();
    const fractionDigits = match?.[1]?.split('.')[1]?.length ?? 0;
    const maxFractionDigits = unit === 'm' ? 6 : 3;
    if (!match || fractionDigits > maxFractionDigits) {
      throw new RangeError(
        `Invalid contextWindow '${value}': expected a positive integer or K/M value`,
      );
    }
    const multiplier = unit === 'm' ? 1_000_000 : 1_000;
    tokens = Number(match[1]) * multiplier;
  }

  if (!Number.isSafeInteger(tokens) || tokens <= 0) {
    throw new RangeError(
      `Invalid contextWindow '${value}': token count must be a positive integer`,
    );
  }

  return { tokens, estimated: false };
}

/** 模型配置档案；provider 是 wire 协议族而非厂商名，绑定必须与适配器声明一致（见 validateModelBinding）。 */
export interface ModelProfile {
  id: string;
  name: string;
  provider: ModelProtocol;
  baseURL: string;
  /** 承载密钥的环境变量名；core 不直接读取，由宿主解析后注入 Provider。 */
  apiKeyEnv: string;
  apiKey?: string;
  modelName: string;
  /** 未声明时按 DEFAULT_CONTEXT_WINDOW_TOKENS 估算；解析规则见 resolveContextWindow。 */
  contextWindow?: ContextWindowValue;
  supportsThinking?: boolean;
  /** 是否原生支持图像等多模态输入；纯能力标签，不参与协议绑定校验。 */
  supportsVision?: boolean;
  /** 百万 Token 挂牌单价元数据；缺省时本地成本标记为未配置单价，不按零伪造免费。 */
  pricing?: ModelPricing;
  /**
   * 自定义厂商的展示名（如 'magpie'）。
   *
   * 只有用户自建端点使用；内置模型始终为空。宿主据此把同一厂商的多个自建模型归入
   * 独立分组（桌面左栏与 CLI /model 菜单同源），缺省时归入「自定义端点 / 其它」兜底桶。
   * 纯展示字段：不参与协议、端点与绑定校验（validateModelBinding 不比较它）。
   */
  vendorName?: string;
  /**
   * 是否停用（纯可用性开关，缺省视为启用）。
   *
   * 停用只影响选择入口（CLI /model 菜单、桌面设置与新建会话默认模型），不参与协议、
   * 端点与绑定校验（validateModelBinding 不比较它）。内置清单可把依赖本机服务的条目
   * （如 Ollama）默认置为停用，用户启用后由全局配置覆盖。
   */
  disabled?: boolean;
  /** 单次输出上限；参与上下文预算推导，缺省按 4096 预留。 */
  maxOutputTokens?: number;
  chatCapabilities?: ChatCapabilities;
  /** Anthropic 请求携带的 workspace；参与绑定一致性校验。 */
  anthropicWorkspaceId?: string;
}

/** 角色到 Profile / Provider 配对的解析接口；实现必须保证配对一致且 profile 以副本返回。 */
export interface ModelRouter {
  resolve(role?: ModelRole): ModelProvider;
  getProfile(role?: ModelRole): ModelProfile;
}

/** 校验内置适配器的实际请求目标；旧自定义 Provider 由宿主显式提供绑定。 */
export function validateModelBinding(profile: ModelProfile, provider: ModelProvider): void {
  const binding = provider.binding;
  if (
    binding &&
    (binding.protocol !== profile.provider ||
      binding.modelName !== profile.modelName ||
      binding.baseURL.replace(/\/+$/, '') !== profile.baseURL.replace(/\/+$/, '') ||
      binding.workspaceId !== profile.anthropicWorkspaceId)
  ) {
    throw new ModelError('Model profile and provider binding do not match', {
      stage: 'request',
      retryable: false,
    });
  }
}

/** 保存原子 Profile/Provider 配对；普通与摘要查询可回退 default，显式任务严格解析。 */
export class SimpleModelRouter implements ModelRouter {
  private readonly providers = new Map<ModelRole, ModelProvider>();
  private readonly profiles = new Map<ModelRole, ModelProfile>();
  private defaultRole: ModelRole = 'default';

  constructor(defaultProfile: ModelProfile, defaultProvider: ModelProvider) {
    this.setRole('default', defaultProfile, defaultProvider);
  }

  /** 校验配对后同时替换两者并保存配置副本，校验失败不污染既有绑定。 */
  setRole(role: ModelRole, profile: ModelProfile, provider: ModelProvider): void {
    validateModelBinding(profile, provider);
    this.profiles.set(role, structuredClone(profile));
    this.providers.set(role, provider);
  }

  /** 显式场景要求存在绑定；只有普通查询和摘要允许既有默认回退。 */
  getBinding(
    role: ModelRole = 'default',
    strict = false,
  ): { profile: ModelProfile; provider: ModelProvider } {
    if (strict && (!this.profiles.has(role) || !this.providers.has(role)))
      throw new ModelError(`Model role '${role}' is not configured`, {
        stage: 'request',
        retryable: false,
      });
    return { profile: structuredClone(this.getProfile(role)), provider: this.resolve(role) };
  }

  resolve(role: ModelRole = 'default'): ModelProvider {
    return this.providers.get(role) ?? this.providers.get('default')!;
  }

  /** 返回指定角色或默认模型的独立副本，调用方不能改写在途绑定。 */
  getProfile(role: ModelRole = 'default'): ModelProfile {
    return structuredClone(this.profiles.get(role) ?? this.profiles.get('default')!);
  }
}
