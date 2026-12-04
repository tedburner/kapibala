import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type ModelProfile,
  type PermissionRule,
  type SessionMode,
  type ShellPreference,
  resolveContextWindow,
  validatePermissionRules,
} from '@kiturone/kapibala';

/** 场景角色 → 模型 Profile id 的显式绑定；缺省角色运行在 defaultModel 之上。 */
export interface ModelRoutingConfig {
  planning?: string;
  execution?: string;
  summary?: string;
  fast?: string;
}

/**
 * 磁盘配置文件（全局与项目共用同一结构）。
 * 项目配置受信任后合并进全局，但权限、shell 与信任列表只能来自用户级设置。
 * 「读全局 → 改一处 → 写回」必须基于磁盘原始配置，不得回写 loadSettings 的合并结果。
 */
export interface UserSettings {
  $schema?: string;
  defaultModel: string;
  modelRouting?: ModelRoutingConfig;
  profiles: ModelProfile[];
  /** 已由用户永久信任的项目真实绝对路径，仅允许从全局配置加载。 */
  trustedProjects?: string[];
  /** 只有用户级设置可指定默认模式，FullAccess 仍须本次会话主动选择。 */
  permissionMode?: SessionMode;
  /** 只有用户级设置可提供可执行授权规则。 */
  permissionRules?: PermissionRule[];
  /** 项目设置不可启用或更换命令解释器。 */
  shell?: { enabled?: boolean; preference?: ShellPreference };
  /** 技能默认开启；项目层只可关闭或补充禁用名称，不能解除全局限制。 */
  skills?: { enabled?: boolean; disabled?: string[] };
  /** 用户禁用的声明式插件包 ID 列表（仅全局层保存；项目层可额外补充禁用）。 */
  disabledPlugins?: string[];
  /**
   * 该配置所依据的内置模型清单版本。
   * 缺失或落后于 BUILTIN_CATALOG_VERSION 时，启动阶段会执行一次目录升级（见 migrateBuiltinCatalog）。
   * 没有这个字段，老用户的配置永远是首次写入那天的快照 —— 厂商换代后菜单里还挂着已退役的模型。
   */
  builtinCatalogVersion?: number;
}

/** 配置加载的范围控制；cwd / homeDir 缺省取当前目录与用户主目录。 */
export interface LoadSettingsOptions {
  cwd?: string;
  homeDir?: string;
  /** 设为 false 时只读取内置与全局层，供全局配置写入流程使用。 */
  includeProject?: boolean;
}

/** 检测到未信任项目的待确认信息：内容尚未读取，只记录项目与配置文件路径。 */
export interface PendingProjectSettings {
  projectPath: string;
  settingsPath: string;
}

/** loadSettings 的结果：有效设置、生效文件路径，以及（若存在）等待信任确认的项目。 */
export interface LoadedSettings {
  settings: UserSettings;
  sourcePath?: string;
  pendingProject?: PendingProjectSettings;
}

/**
 * 内置模型清单版本。**改动 BUILTIN_PROFILES 就必须 +1**，否则老用户不会触发目录升级
 * （migrateBuiltinCatalog 只在版本落后时执行），菜单里会一直挂着已退役的模型。
 */
export const BUILTIN_CATALOG_VERSION = 6;

/**
 * 内置模型清单。
 *
 * 这里的 id / modelName / 上下文窗口按各家官方文档核对（核实日期 2026-09-20），
 * 不要再凭印象补模型 —— 写错 modelName 的代价是用户配置完直接 404。
 * 详细出处见 README「内置模型清单」一节。
 */
export const BUILTIN_PROFILES: ModelProfile[] = [
  // ── DeepSeek ────────────────────────────────────────────────────────────
  // deepseek-chat / deepseek-reasoner 已于 2026-07-24 退役并不可访问；
  // deepseek-v4-flash 的模型本身也已退役，官方只保留同名别名路由到 V4.1-Flash，
  // 所以这里只列 current 的两个 id，避免菜单里出现两个指向同一后端的重复项。
  {
    id: 'deepseek-flash',
    name: 'DeepSeek Flash (V4.1-Flash)',
    provider: 'openai-compatible',
    baseURL: 'https://api.deepseek.com/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    modelName: 'deepseek-flash',
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: false,
    pricing: {
      currency: 'CNY',
      inputPerMillion: 1,
      cacheReadPerMillion: 0.1,
      outputPerMillion: 2,
    },
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    provider: 'openai-compatible',
    baseURL: 'https://api.deepseek.com/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    modelName: 'deepseek-v4-pro',
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: false,
    pricing: {
      currency: 'CNY',
      inputPerMillion: 2,
      cacheReadPerMillion: 0.2,
      outputPerMillion: 8,
    },
  },
  // ── OpenAI ──────────────────────────────────────────────────────────────
  {
    id: 'gpt-6-astra',
    name: 'OpenAI GPT-6 Astra',
    provider: 'openai-responses',
    maxOutputTokens: 32768,
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    modelName: 'gpt-6-astra',
    contextWindow: 1050000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'USD',
      inputPerMillion: 5,
      cacheReadPerMillion: 0.5,
      outputPerMillion: 20,
    },
  },
  {
    id: 'gpt-5.6-sol',
    name: 'OpenAI GPT-5.6 Sol',
    provider: 'openai-responses',
    maxOutputTokens: 32768,
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    modelName: 'gpt-5.6-sol',
    contextWindow: 1050000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'USD',
      inputPerMillion: 2.5,
      cacheReadPerMillion: 0.25,
      outputPerMillion: 10,
    },
  },
  {
    id: 'gpt-5.6-terra',
    name: 'OpenAI GPT-5.6 Terra',
    provider: 'openai-responses',
    maxOutputTokens: 32768,
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    modelName: 'gpt-5.6-terra',
    contextWindow: 1050000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'USD',
      inputPerMillion: 1.25,
      cacheReadPerMillion: 0.125,
      outputPerMillion: 5,
    },
  },
  {
    id: 'gpt-5.6-luna',
    name: 'OpenAI GPT-5.6 Luna',
    provider: 'openai-responses',
    maxOutputTokens: 32768,
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    modelName: 'gpt-5.6-luna',
    contextWindow: 1050000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'USD',
      inputPerMillion: 0.25,
      cacheReadPerMillion: 0.025,
      outputPerMillion: 2,
    },
  },
  // ── Anthropic ───────────────────────────────────────────────────────────
  {
    id: 'claude-fable-5-1',
    name: 'Claude Fable 5.1',
    provider: 'anthropic',
    maxOutputTokens: 16384,
    baseURL: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    modelName: 'claude-fable-5-1',
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'USD',
      inputPerMillion: 10,
      cacheReadPerMillion: 1,
      cacheWritePerMillion: 12.5,
      outputPerMillion: 50,
    },
  },
  {
    id: 'claude-opus-5',
    name: 'Claude Opus 5',
    provider: 'anthropic',
    maxOutputTokens: 16384,
    baseURL: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    modelName: 'claude-opus-5',
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'USD',
      inputPerMillion: 5,
      cacheReadPerMillion: 0.5,
      cacheWritePerMillion: 6.25,
      outputPerMillion: 25,
    },
  },
  {
    id: 'claude-sonnet-5',
    name: 'Claude Sonnet 5',
    provider: 'anthropic',
    maxOutputTokens: 16384,
    baseURL: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    modelName: 'claude-sonnet-5',
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'USD',
      inputPerMillion: 3,
      cacheReadPerMillion: 0.3,
      cacheWritePerMillion: 3.75,
      outputPerMillion: 15,
    },
  },
  {
    id: 'claude-haiku-4-5',
    name: 'Claude Haiku 4.5',
    provider: 'anthropic',
    maxOutputTokens: 16384,
    baseURL: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    modelName: 'claude-haiku-4-5',
    contextWindow: 200000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'USD',
      inputPerMillion: 1,
      cacheReadPerMillion: 0.1,
      cacheWritePerMillion: 1.25,
      outputPerMillion: 5,
    },
  },
  // ── Google Gemini ───────────────────────────────────────────────────────
  {
    id: 'gemini-3.1-pro-preview',
    name: 'Gemini 3.1 Pro',
    provider: 'openai-compatible',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    apiKeyEnv: 'GEMINI_API_KEY',
    modelName: 'gemini-3.1-pro-preview',
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'USD',
      inputPerMillion: 2,
      cacheReadPerMillion: 0.2,
      outputPerMillion: 12,
    },
  },
  {
    id: 'gemini-3-flash-preview',
    name: 'Gemini 3 Flash',
    provider: 'openai-compatible',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    apiKeyEnv: 'GEMINI_API_KEY',
    modelName: 'gemini-3-flash-preview',
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'USD',
      inputPerMillion: 0.5,
      cacheReadPerMillion: 0.05,
      outputPerMillion: 3,
    },
  },
  // ── 通义千问 ────────────────────────────────────────────────────────────
  {
    id: 'qwen3.8-max',
    name: 'Qwen3.8-Max',
    provider: 'openai-compatible',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    modelName: 'qwen3.8-max',
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'CNY',
      inputPerMillion: 2.4,
      cacheReadPerMillion: 0.48,
      outputPerMillion: 9.6,
    },
  },
  {
    id: 'qwen3.8-flash',
    name: 'Qwen3.8-Flash',
    provider: 'openai-compatible',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    modelName: 'qwen3.8-flash',
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: false,
    pricing: {
      currency: 'CNY',
      inputPerMillion: 0.3,
      cacheReadPerMillion: 0.06,
      outputPerMillion: 1.2,
    },
  },
  {
    id: 'qwen3.7-plus',
    name: 'Qwen3.7-Plus',
    provider: 'openai-compatible',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    modelName: 'qwen3.7-plus',
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'CNY',
      inputPerMillion: 0.8,
      cacheReadPerMillion: 0.16,
      outputPerMillion: 2,
    },
  },
  // ── Kimi（月之暗面）─────────────────────────────────────────────────────
  {
    id: 'kimi-k3',
    name: 'Kimi K3',
    provider: 'openai-compatible',
    baseURL: 'https://api.moonshot.cn/v1',
    apiKeyEnv: 'MOONSHOT_API_KEY',
    modelName: 'kimi-k3',
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'CNY',
      inputPerMillion: 4,
      cacheReadPerMillion: 1,
      outputPerMillion: 16,
    },
  },
  {
    id: 'kimi-k2.7-code',
    name: 'Kimi K2.7 Code',
    provider: 'openai-compatible',
    baseURL: 'https://api.moonshot.cn/v1',
    apiKeyEnv: 'MOONSHOT_API_KEY',
    modelName: 'kimi-k2.7-code',
    contextWindow: 256000,
    supportsThinking: true,
    supportsVision: false,
    pricing: {
      currency: 'CNY',
      inputPerMillion: 2,
      cacheReadPerMillion: 0.5,
      outputPerMillion: 8,
    },
  },
  // ── 智谱 GLM ────────────────────────────────────────────────────────────
  {
    id: 'glm-5.3',
    name: 'GLM-5.3',
    provider: 'openai-compatible',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyEnv: 'ZHIPU_API_KEY',
    modelName: 'glm-5.3',
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: true,
    pricing: {
      currency: 'CNY',
      inputPerMillion: 4,
      cacheReadPerMillion: 0.8,
      outputPerMillion: 16,
    },
  },
  {
    id: 'glm-5.3-flash',
    name: 'GLM-5.3-Flash',
    provider: 'openai-compatible',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyEnv: 'ZHIPU_API_KEY',
    modelName: 'glm-5.3-flash',
    contextWindow: 1000000,
    supportsThinking: true,
    supportsVision: false,
    pricing: {
      currency: 'CNY',
      inputPerMillion: 0.1,
      cacheReadPerMillion: 0.02,
      outputPerMillion: 0.4,
    },
  },
  // ── 本地 Ollama ─────────────────────────────────────────────────────────
  // 本机是否装了 Ollama 无法在配置层判定，默认停用：不占选择列表，用户装了再打开。
  {
    id: 'ollama',
    name: 'Local Ollama (gpt-oss:20b)',
    provider: 'openai-compatible',
    baseURL: 'http://localhost:11434/v1',
    apiKeyEnv: 'NONE',
    apiKey: 'ollama',
    modelName: 'gpt-oss:20b',
    contextWindow: 131072,
    supportsVision: false,
    pricing: {
      currency: 'USD',
      inputPerMillion: 0,
      outputPerMillion: 0,
    },
    disabled: true,
  },
];

/** 默认模型 id。指向 BUILTIN_PROFILES 中「快 + 便宜 + 长上下文」的那一档。 */
export const DEFAULT_MODEL_ID = 'deepseek-flash';

/** 配置里的 $schema 指向，写入与读取共用一份，避免两处字符串漂移。 */
export const KAPIBALA_SCHEMA_URL =
  'https://raw.githubusercontent.com/tedburner/kapibala/main/schemas/settings.schema.json';

/**
 * 旧内置 id → 现役内置 id 的重定向表。
 *
 * 覆盖两类：厂商已退役的模型（deepseek-chat / deepseek-reasoner），以及本清单不再推荐的
 * 上代模型（gpt-4o 系列、qwen-plus）。两者都做重定向，老用户的默认模型与密钥才能平滑
 * 过渡到新档位，而不是在菜单里留一个指向旧 modelName 的死条目。
 *
 * **从内置清单删掉任何一个 id，都必须在这里补一条重定向**，否则它会在用户配置里变成孤儿。
 * 迁移时必须把密钥一起带过去：`deepseek-v4-flash` 往往是用户唯一存有 DeepSeek key 的
 * profile，直接删掉会把密钥一起抹掉，而密钥丢失是不可逆的。
 */
export const LEGACY_PROFILE_REDIRECT: Record<string, string> = {
  'deepseek-chat': 'deepseek-flash',
  'deepseek-reasoner': 'deepseek-v4-pro',
  'deepseek-v4-flash': 'deepseek-flash',
  'gpt-4o': 'gpt-5.6-terra',
  'gpt-4o-mini': 'gpt-5.6-luna',
  'o3-mini': 'gpt-5.6-sol',
  'qwen-plus': 'qwen3.8-flash',
};

/** 由内置清单持有、允许目录升级覆盖的字段（apiKey 不在其中，必须原样保留）。 */
const CATALOG_OWNED_FIELDS = [
  'name',
  'provider',
  'baseURL',
  'apiKeyEnv',
  'modelName',
  'contextWindow',
  'supportsThinking',
  'supportsVision',
  'pricing',
] as const satisfies readonly (keyof ModelProfile)[];

/** 无需密钥的本地端点(如 Ollama)的 apiKeyEnv 约定值 */
export const API_KEY_ENV_NONE = 'NONE';

/** 用户级配置文件路径：<homeDir>/.kapibala/settings.json。 */
export function getGlobalSettingsPath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.kapibala', 'settings.json');
}

/** 项目级配置文件路径：<cwd>/.kapibala/settings.json。 */
export function getProjectSettingsPath(cwd = process.cwd()): string {
  return path.join(cwd, '.kapibala', 'settings.json');
}

/**
 * 读取**磁盘上原始**的全局配置，不做内置清单合并，也不做值校验。
 *
 * 所有「读全局 → 改一处 → 写回」的路径都必须用它，不能用 loadSettings()：
 * loadSettings 的返回值已经和 BUILTIN_PROFILES 合并过，整份写回会把用户从未启用的内置
 * 模型全部物化进配置文件（实测 profile 数 9 → 10，凭空多出一个 deepseek-flash）。
 *
 * 注意：本函数可能返回含非法 `contextWindow` 的配置（原样透传）。
 * 写回路径不要直接用它的返回值落盘 —— 应改用 {@link loadGlobalSettingsForWrite}，
 * 由 saveGlobalSettings 的写前校验兜底，避免坏值进入运行时。
 */
export function readRawGlobalSettings(
  options: Pick<LoadSettingsOptions, 'homeDir'> = {},
): UserSettings | undefined {
  const globalPath = getGlobalSettingsPath(options.homeDir);
  if (!fs.existsSync(globalPath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(globalPath, 'utf-8')) as UserSettings;
    if (!Array.isArray(parsed?.profiles)) return undefined;
    return parsed;
  } catch (err: unknown) {
    console.error(
      `[kapibala] Failed to parse global settings (${globalPath}): ${(err as Error).message}`,
    );
    return undefined;
  }
}

/** 内置清单 + 默认值构成的基础配置（未与任何磁盘文件合并）。 */
function createBaseSettings(): UserSettings {
  return {
    $schema: KAPIBALA_SCHEMA_URL,
    defaultModel: DEFAULT_MODEL_ID,
    profiles: [...BUILTIN_PROFILES],
    builtinCatalogVersion: BUILTIN_CATALOG_VERSION,
  };
}

/**
 * 全新的用户级配置骨架：**不含任何内置 profile**。
 *
 * 写盘时用它做起点，配置文件里就只会有用户真正配置过的模型 —— 内置清单继续由代码提供，
 * 升级时不需要改用户文件。反之若拿合并结果回写，用户从未启用过的内置模型会被物化进配置。
 */
export function createUserSettingsSkeleton(): UserSettings {
  return {
    $schema: KAPIBALA_SCHEMA_URL,
    defaultModel: DEFAULT_MODEL_ID,
    profiles: [],
  };
}

/**
 * 为「读全局 → 写回」路径加载磁盘原始全局配置。
 *
 * 与 {@link readRawGlobalSettings} 的区别在于失败语义：
 * 文件不存在时返回空骨架（首次配置是合法场景）；但**文件存在却无法安全使用**
 * （JSON 损坏、profiles 缺失、任一 profile 的 contextWindow 非法）时直接抛错。
 * 这些路径的返回值会被整体写回 —— 若此时静默回退空骨架，用户的全部 profile
 * （含内联 apiKey）会在下一次写盘时被无声清空，宁可中止也要保住数据。
 */
export function loadGlobalSettingsForWrite(
  options: Pick<LoadSettingsOptions, 'homeDir'> = {},
): UserSettings {
  const globalPath = getGlobalSettingsPath(options.homeDir);
  if (!fs.existsSync(globalPath)) return createUserSettingsSkeleton();
  try {
    const parsed = JSON.parse(fs.readFileSync(globalPath, 'utf-8')) as UserSettings;
    if (!Array.isArray(parsed?.profiles)) {
      throw new Error('profiles 字段缺失或不是数组');
    }
    validateProfileContextWindows(parsed.profiles);
    return parsed;
  } catch (err: unknown) {
    throw new Error(
      `[kapibala] 全局配置存在但无法安全读取 (${globalPath})：${(err as Error).message}。为避免覆盖丢失已有 profiles，已中止本次写入；请先修复该文件后重试。`,
    );
  }
}

/**
 * 沿重定向表把指向旧内置 id 的引用改到现役模型上。
 *
 * 项目配置里也可能写着旧 id，而项目配置不参与目录升级（那是用户的仓库文件），
 * 所以每次加载后都做一次内存内的引用重映射，保证 defaultModel 不会指向不存在的 profile。
 */
function remapLegacyReferences(settings: UserSettings): UserSettings {
  const remap = (id: string | undefined): string | undefined => {
    let current = id;
    const guard = new Set<string>();
    while (current && LEGACY_PROFILE_REDIRECT[current] && !guard.has(current)) {
      guard.add(current);
      current = LEGACY_PROFILE_REDIRECT[current];
    }
    return current;
  };

  settings.defaultModel = remap(settings.defaultModel) ?? DEFAULT_MODEL_ID;
  if (settings.modelRouting && typeof settings.modelRouting === 'object') {
    const routing = settings.modelRouting;
    // 仅挂载实际绑定的非空角色键，禁止写入值为 undefined 的自有属性：
    // 桌面端 RpcEndpoint 在 JSON 序列化前直接对内存对象执行 Zod z.record(z.string(), z.string()) 校验，
    // 挂载 { summary: undefined } 会令 settings.read 整体校验失败。
    const nextRouting: ModelRoutingConfig = {};
    for (const role of ['planning', 'execution', 'summary', 'fast'] as const) {
      const target = typeof routing[role] === 'string' ? remap(routing[role].trim()) : undefined;
      if (target) nextRouting[role] = target;
    }
    settings.modelRouting = Object.keys(nextRouting).length > 0 ? nextRouting : undefined;
  } else {
    settings.modelRouting = undefined;
  }
  return settings;
}

/** 目录升级结果；changed 为 false 时 settings 即原样返回的输入。 */
export interface CatalogMigrationResult {
  settings: UserSettings;
  /** 人类可读的变更说明，供启动时提示用户 */
  changes: string[];
  changed: boolean;
}

/**
 * 把存量配置升级到当前内置清单。
 *
 * 三类动作：
 *   1. 旧 id 重定向 —— 目标 profile 已存在时合并（密钥优先补给无密钥的一方），否则原地改名；
 *   2. 目录字段同步 —— 已存 profile 若命中内置 id，刷新 name/modelName/上下文/思考标记，
 *      **apiKey 原样保留**；
 *   3. 引用重映射 —— defaultModel 与 modelRouting 里的旧 id 改到现役模型。
 *
 * 刻意**不新增**内置 profile：那些模型由 loadSettings 从代码侧合并进来，写进用户文件既无必要
 * 又会把一份用户从未启用过的清单物化到磁盘上。用户自建的 profile 一律原样保留。
 *
 * 纯函数：不改磁盘、不改入参，便于测试与 dry-run。
 */
export function migrateBuiltinCatalog(raw: UserSettings): CatalogMigrationResult {
  if (raw.builtinCatalogVersion === BUILTIN_CATALOG_VERSION) {
    return { settings: raw, changes: [], changed: false };
  }

  const changes: string[] = [];
  const profiles: ModelProfile[] = (raw.profiles ?? []).map((profile) => ({ ...profile }));

  // 1. 旧 id 重定向 + 同 id 合并。
  //
  // 不能只找「由别的旧 id 重定向过来的兄弟」：用户的配置里可能同时存在
  // `deepseek-v4-flash`（有密钥）与 `deepseek-flash`（无密钥）两条，前者重定向后的 id
  // 会和后者撞车。若不做合并就会产出两条同 id 的 profile，菜单里出现重复项，
  // 后续按 id 查找也会取到不可预期的那一条。故按**最终 id** 归类，Map 的插入序即输出序。
  const merged = new Map<string, ModelProfile>();
  for (const profile of profiles) {
    const targetId = LEGACY_PROFILE_REDIRECT[profile.id] ?? profile.id;
    const existing = merged.get(targetId);
    if (!existing) {
      merged.set(targetId, { ...profile, id: targetId });
      if (targetId !== profile.id) changes.push(`'${profile.id}' → 已改用 '${targetId}'`);
      continue;
    }
    // 密钥补给无密钥的一方：先到的那条若没密钥，就用后来这条的补上；
    // 两边都有则保留先到的，不做覆盖（避免静默替换用户正在用的凭证）。
    if (!existing.apiKey?.trim() && profile.apiKey?.trim()) {
      existing.apiKey = profile.apiKey;
      changes.push(`'${profile.id}' 的 API Key 已迁移到 '${targetId}'`);
    }
    changes.push(
      targetId === profile.id
        ? `已合并重复的 '${targetId}' 配置`
        : `已移除旧模型 '${profile.id}'（改用 '${targetId}'）`,
    );
  }
  const redirected = [...merged.values()];

  // 2. 目录字段同步（只针对已存在的 profile）
  const builtinById = new Map(BUILTIN_PROFILES.map((profile) => [profile.id, profile]));
  const synced = redirected.map((profile) => {
    const builtin = builtinById.get(profile.id);
    if (!builtin) return profile;
    const drifted = CATALOG_OWNED_FIELDS.filter(
      (field) => JSON.stringify(profile[field]) !== JSON.stringify(builtin[field]),
    ) as string[];
    if (drifted.length > 0) {
      changes.push(`'${profile.id}' 已更新 ${drifted.join('/')}`);
    }
    // 显式逐字段同步，而不是泛型遍历赋值：字段少、类型安全，
    // 也从结构上保证不会把 apiKey 这类用户数据卷进来。
    return {
      ...profile,
      name: builtin.name,
      provider: builtin.provider,
      baseURL: builtin.baseURL,
      apiKeyEnv: builtin.apiKeyEnv,
      modelName: builtin.modelName,
      contextWindow: builtin.contextWindow,
      supportsThinking: builtin.supportsThinking,
      supportsVision: builtin.supportsVision,
      pricing: builtin.pricing ? { ...builtin.pricing } : undefined,
      maxOutputTokens: profile.maxOutputTokens ?? builtin.maxOutputTokens,
    };
  });

  const migrated: UserSettings = {
    ...raw,
    profiles: synced,
    builtinCatalogVersion: BUILTIN_CATALOG_VERSION,
  };
  const previousDefault = migrated.defaultModel;
  remapLegacyReferences(migrated);
  if (previousDefault !== migrated.defaultModel) {
    changes.push(`默认模型 '${previousDefault}' → '${migrated.defaultModel}'`);
  }

  return { settings: migrated, changes, changed: changes.length > 0 };
}

/**
 * 启动阶段的目录升级：读磁盘原始全局配置 → 迁移 → 仅在确有变更时写回。
 * 返回变更说明（空数组表示无需升级）。配置损坏时静默跳过，不能因此挡住启动。
 */
export function migrateGlobalSettingsCatalog(
  options: Pick<LoadSettingsOptions, 'homeDir'> = {},
): string[] {
  const raw = readRawGlobalSettings(options);
  if (!raw) return [];
  const { changed } = migrateBuiltinCatalog(raw);
  if (!changed) return [];
  let changes: string[] = [];
  mutateGlobalSettings((latest) => {
    const migration = migrateBuiltinCatalog(latest);
    changes = migration.changes;
    Object.assign(latest, migration.settings);
  }, options);
  return changes;
}

/**
 * 加载全局配置，并仅在当前项目已被永久信任时合并项目配置。
 * 未信任项目只返回其路径，调用方必须先完成交互确认，不能读取其中内容。
 */
export function loadSettings(options: LoadSettingsOptions = {}): LoadedSettings {
  const cwd = options.cwd ?? process.cwd();
  const projectSettingsPath = getProjectSettingsPath(cwd);
  const globalPath = getGlobalSettingsPath(options.homeDir);

  let settings: UserSettings = createBaseSettings();

  let sourcePath: string | undefined;

  // 1. 全局配置兜底
  if (fs.existsSync(globalPath)) {
    try {
      const raw = fs.readFileSync(globalPath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed?.permissionMode === 'FullAccess') {
        console.error(
          `[kapibala] User settings cannot default to FullAccess (${globalPath}); using Approval.`,
        );
        const { permissionMode: _rejectedMode, ...safeParsed } = parsed;
        settings = mergeSettings(settings, safeParsed, true);
        settings.permissionMode = 'Approval';
      } else {
        settings = mergeSettings(settings, parsed, true);
      }
      sourcePath = globalPath;
    } catch (err: unknown) {
      if (err instanceof InvalidPermissionSettings || err instanceof InvalidModelSettings)
        throw err;
      // 损坏配置不能静默吞掉：用户会以为配置生效了，实际一直在跑默认值
      console.error(
        `[kapibala] Failed to parse global settings (${globalPath}): ${(err as Error).message}`,
      );
    }
  }

  // 2. 项目配置是仓库输入：未获永久信任前只检测文件存在，不读取其内容。
  if (options.includeProject !== false && fs.existsSync(projectSettingsPath)) {
    const realProjectPath = normalizeProjectPath(cwd);
    if (!isProjectTrusted(settings, realProjectPath)) {
      return {
        settings: remapLegacyReferences(settings),
        sourcePath,
        pendingProject: { projectPath: realProjectPath, settingsPath: projectSettingsPath },
      };
    }

    try {
      const raw = fs.readFileSync(projectSettingsPath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed?.permissionMode === 'FullAccess') {
        console.error(
          `[kapibala] Project settings cannot default to FullAccess (${projectSettingsPath}); using Approval.`,
        );
        const { permissionMode: _rejectedMode, ...safeProjectSettings } = parsed;
        settings = mergeSettings(settings, safeProjectSettings, false);
        settings.permissionMode = 'Approval';
      } else {
        settings = mergeSettings(settings, parsed, false);
      }
      sourcePath = projectSettingsPath;
    } catch (err: unknown) {
      if (err instanceof InvalidPermissionSettings || err instanceof InvalidModelSettings)
        throw err;
      console.error(
        `[kapibala] Failed to parse project settings (${projectSettingsPath}): ${(err as Error).message}`,
      );
    }
  }

  return { settings: remapLegacyReferences(settings), sourcePath };
}

/**
 * 事务内部的原子替换原语；生产字段变更必须调用 mutateGlobalSettings 持锁重读。
 * 此函数保留给既有测试夹具，不单独提供并发读改写保证；失败保留旧文件和完整入参。
 * 成功后将迁移后的 profiles、引用及版本号一并同步回入参；调用方须重新读取其中的
 * Profile，不能依赖保存前的对象引用，避免连续保存时以新版本号覆盖回旧协议。
 */
export function saveGlobalSettings(
  settings: UserSettings,
  options: Pick<LoadSettingsOptions, 'homeDir'> = {},
): string {
  validateProfileContextWindows(settings.profiles);
  validateSkillSettings(settings.skills);
  // 盖章前先同步目录字段：若启动迁移失败（仅告警放行），后续写盘不能把旧协议字段
  // 连同新版本号一起固化进用户文件，否则迁移永不触发。
  const migrated = migrateBuiltinCatalog(settings).settings;
  const globalPath = getGlobalSettingsPath(options.homeDir);
  const dir = path.dirname(globalPath);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const content = JSON.stringify(
    { ...migrated, builtinCatalogVersion: BUILTIN_CATALOG_VERSION },
    null,
    2,
  );
  const temporaryPath = `${globalPath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, content, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporaryPath, globalPath);
  } catch (error) {
    try {
      fs.unlinkSync(temporaryPath);
    } catch {
      /* 写入失败或文件尚未建立。 */
    }
    throw error;
  }
  Object.assign(settings, migrated, { builtinCatalogVersion: BUILTIN_CATALOG_VERSION });
  try {
    fs.chmodSync(globalPath, 0o600);
  } catch {
    // 某些平台不支持 POSIX mode；写入仍成功，CLI 会在保存密钥前明确提示存储位置。
  }
  return globalPath;
}

/**
 * 全局字段变更的唯一生产写入口：独占锁内重读、同步修改、校验并原子替换。
 * 回调不得等待输入或网络；竞争立即报 SETTINGS_BUSY，不按 PID/时间抢占遗留锁。
 * 损坏配置或回调失败保留原文件，释放时核验随机所有者，绝不删除他人的锁。
 */
export function mutateGlobalSettings(
  mutate: (settings: UserSettings) => void,
  options: Pick<LoadSettingsOptions, 'homeDir'> = {},
): string {
  const file = getGlobalSettingsPath(options.homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const owner = randomUUID();
  let descriptor: number;
  try {
    descriptor = fs.openSync(lock, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw Object.assign(
        new Error(
          `SETTINGS_BUSY: 全局配置锁 ${lock} 已存在；请确认所有写入进程退出后人工核验，不能自动抢锁。`,
        ),
        { code: 'SETTINGS_BUSY' },
      );
    throw error;
  }
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ owner, pid: process.pid }));
    const draft = loadGlobalSettingsForWrite(options);
    const result: unknown = mutate(draft);
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      // 非法异步回调即便稍后拒绝也不能变成未处理异常，更不能在锁外落盘。
      void Promise.resolve(result).catch(() => {});
      throw new Error('配置事务回调必须同步完成');
    }
    return saveGlobalSettings(draft, options);
  } finally {
    fs.closeSync(descriptor);
    try {
      if (JSON.parse(fs.readFileSync(lock, 'utf8')).owner === owner) fs.unlinkSync(lock);
    } catch {
      /* 锁被移除、替换或损坏时保留现场，不删除无法确认身份的文件。 */
    }
  }
}

/** 只把项目真实路径写入原始全局信任列表；不将合并后的模型或项目配置反写全局。 */
export function trustProject(
  settings: UserSettings,
  projectPath: string,
  options: Pick<LoadSettingsOptions, 'homeDir'> = {},
): string {
  const normalized = normalizeProjectPath(projectPath);
  let committed: string[] = [];
  const savedPath = mutateGlobalSettings((raw) => {
    const trustedProjects = raw.trustedProjects ?? [];
    if (!trustedProjects.some((trusted) => pathsEqual(trusted, normalized)))
      raw.trustedProjects = [...trustedProjects, normalized];
    committed = [...(raw.trustedProjects ?? [])];
  }, options);
  settings.trustedProjects = committed;
  return savedPath;
}

/**
 * 覆盖指定模型的内联 API Key，并把同密钥分组内的冗余副本清掉。
 *
 * 只更新既有 profile，避免拼写错误时静默创建无法使用的配置。
 * 之所以顺带清理同组副本：同一厂商族只应有一份密钥，否则"更新了 pro 的 key、
 * flash 却还在用自己那份旧 key"会变成静默不一致 —— 用户以为改了，实际没生效。
 * 该操作不丢信息，被清掉的密钥在组内仍保留一份。
 */
export function updateProfileApiKey(
  settings: UserSettings,
  profileId: string,
  apiKey: string,
): ModelProfile {
  const profile = settings.profiles.find((candidate) => candidate.id === profileId);
  if (!profile) {
    throw new Error(`Model profile '${profileId}' not found`);
  }
  profile.apiKey = apiKey.trim();

  const group = credentialGroup(profile);
  for (const candidate of settings.profiles) {
    if (candidate.id === profile.id) continue;
    if (candidate.apiKey?.trim() && credentialGroup(candidate) === group) {
      candidate.apiKey = undefined;
    }
  }
  return profile;
}

/** 确保 profile 存在于目标配置；已有同 ID 配置保持不变，避免项目覆盖项反写全局。 */
export function ensureProfile(settings: UserSettings, profile: ModelProfile): ModelProfile {
  const existing = settings.profiles.find((candidate) => candidate.id === profile.id);
  if (existing) return existing;
  const added = { ...profile };
  settings.profiles.push(added);
  return added;
}

/**
 * 密钥来源：inline 配置内联、shared 同厂商族已存密钥复用、none 免密钥端点、
 * env 声明的环境变量、family-env 同族回退环境变量。
 */
export type ApiKeySource = 'inline' | 'shared' | 'none' | 'env' | 'family-env';

/** 密钥解析结果：key 是实际可用值，source 说明它从哪来（供展示与「隐式复用」提示）。 */
export interface ResolvedApiKey {
  key: string;
  source: ApiKeySource;
  /** source 为 'shared' 时，密钥实际来自哪个 profile（同厂商族复用） */
  fromProfileId?: string;
}

/**
 * 密钥复用分组键。
 *
 * 同一厂商族共用一个密钥是刚需：用户不该为 DeepSeek 的 4 个模型输入 4 次同一把 key。
 * 但 `unknown` 不是厂商、只是兜底类，把所有自建端点归为一组会让「OneAPI 网关」和
 * 「本机 vLLM」共用同一把 key —— 那正是跨厂商串号，排障成本极高。
 * 所以：可识别厂商按 family 分组，无法识别时退化到按端点 host 隔离。
 */
export function credentialGroup(profile: ModelProfile): string {
  const family = detectProviderFamily(profile);
  return family === 'unknown' ? `host:${endpointHost(profile)}` : `family:${family}`;
}

const FAMILY_LABELS: Record<ProviderFamily, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google Gemini',
  deepseek: 'DeepSeek',
  qwen: '通义千问',
  moonshot: 'Kimi',
  zhipu: '智谱 GLM',
  ollama: '本地 Ollama',
  unknown: '自定义端点',
};

/** 供 UI 展示的密钥分组名，如「DeepSeek」或自定义端点的 host */
export function describeCredentialGroup(profile: ModelProfile): string {
  const family = detectProviderFamily(profile);
  return family === 'unknown' ? endpointHost(profile) : FAMILY_LABELS[family];
}

/**
 * 解析密钥并说明来源。
 *
 * 顺序：自己的内联密钥 → 免鉴权端点 → 同厂商族已存的密钥 → 声明的环境变量 → 同族环境变量。
 * 「同厂商族已存密钥」这一级是 v0.0.1 缺失的一环：没有它，用户每换一个同厂模型
 * 都要重新输入同一把 key（实测同一把 DeepSeek key 被重复存了两份）。
 */
export function resolveApiKeyDetailed(
  profile: ModelProfile,
  settings?: Pick<UserSettings, 'profiles'>,
): ResolvedApiKey | undefined {
  if (profile.apiKey?.trim()) {
    return { key: profile.apiKey.trim(), source: 'inline' };
  }
  if (profile.apiKeyEnv === API_KEY_ENV_NONE) {
    return { key: 'none', source: 'none' };
  }

  // 同厂商族复用：交互式输入的密钥是最明确的用户意图，优先于外部环境变量。
  const sibling = findGroupSiblingWithKey(profile, settings);
  if (sibling?.apiKey?.trim()) {
    return { key: sibling.apiKey.trim(), source: 'shared', fromProfileId: sibling.id };
  }

  const envVal = process.env[profile.apiKeyEnv];
  if (envVal?.trim()) {
    return { key: envVal.trim(), source: 'env' };
  }

  // 仅在同族 provider 之间回退。
  // 无条件回退到 OPENAI_API_KEY 会让"拿 OpenAI 的 key 去打 DeepSeek 端点"变成静默行为，
  // 用户只会看到一条没头没尾的 401，排障成本极高。
  const fallbackEnv = FAMILY_KEY_ENV[detectProviderFamily(profile)];
  if (fallbackEnv && fallbackEnv !== profile.apiKeyEnv) {
    const fallbackVal = process.env[fallbackEnv];
    if (fallbackVal?.trim()) return { key: fallbackVal.trim(), source: 'family-env' };
  }
  return undefined;
}

/** {@link resolveApiKeyDetailed} 的简版：只要密钥值，不要来源说明。 */
export function resolveApiKey(
  profile: ModelProfile,
  settings?: Pick<UserSettings, 'profiles'>,
): string | undefined {
  return resolveApiKeyDetailed(profile, settings)?.key;
}

/** 在该 profile 所属密钥分组内，找出第一个已配置内联密钥的其它 profile。 */
function findGroupSiblingWithKey(
  profile: ModelProfile,
  settings?: Pick<UserSettings, 'profiles'>,
): ModelProfile | undefined {
  if (!settings || !Array.isArray(settings.profiles)) return undefined;
  const group = credentialGroup(profile);
  return settings.profiles.find(
    (candidate) =>
      candidate.id !== profile.id &&
      Boolean(candidate.apiKey?.trim()) &&
      credentialGroup(candidate) === group,
  );
}

function endpointHost(profile: ModelProfile): string {
  const base = (profile.baseURL || '').trim();
  if (!base) return 'unknown-endpoint';
  try {
    return new URL(base).host.toLowerCase();
  } catch {
    return base.replace(/\/+$/, '').toLowerCase();
  }
}

/** 组内归一的执行摘要：报告哪些 profile 的冗余密钥被清理、每组保留了哪一份。 */
export interface NormalizeGroupKeysResult {
  /** 被清除冗余副本的 profile id */
  cleared: string[];
  /** 每组保留密钥的 profile id */
  kept: string[];
}

/**
 * 组内归一：同一密钥分组只保留一份密钥。
 *
 * 保留优先级：显式指定 → defaultModel 指向的 profile → 配置中靠前者。
 * 只清理冗余副本，不删除密钥本身（同一把 key 仍在组内留存一份）。
 */
export function normalizeGroupApiKeys(
  settings: UserSettings,
  preferredProfileId?: string,
): NormalizeGroupKeysResult {
  const groups = new Map<string, ModelProfile[]>();
  for (const profile of settings.profiles) {
    if (!profile.apiKey?.trim()) continue;
    const group = credentialGroup(profile);
    const members = groups.get(group);
    if (members) members.push(profile);
    else groups.set(group, [profile]);
  }

  const cleared: string[] = [];
  const kept: string[] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const keeper =
      members.find((member) => member.id === preferredProfileId) ??
      members.find((member) => member.id === settings.defaultModel) ??
      members[0]!;
    for (const member of members) {
      if (member.id === keeper.id) continue;
      member.apiKey = undefined;
      cleared.push(member.id);
    }
    kept.push(keeper.id);
  }
  return { cleared, kept };
}

/** 环境变量覆盖端点(设计文档 §5.1.3)：OPENAI_BASE_URL / DEEPSEEK_BASE_URL */
export function resolveBaseURL(profile: ModelProfile): string {
  const envName = FAMILY_BASE_URL_ENV[detectProviderFamily(profile)];
  const override = envName ? process.env[envName]?.trim() : undefined;
  return (override || profile.baseURL || '').replace(/\/+$/, '');
}

/** 厂商族；unknown 为无法识别的自建端点兜底，不参与同族密钥复用与环境变量回退。 */
export type ProviderFamily =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'deepseek'
  | 'qwen'
  | 'moonshot'
  | 'zhipu'
  | 'ollama'
  | 'unknown';

/**
 * 从 profile 的 baseURL 推断所属厂商族；**只有端点证据才归族**。
 *
 * 厂商族决定三件有副作用的事：同组密钥共享与归一（credentialGroup）、同族环境变量回退
 * （FAMILY_KEY_ENV）与端点环境变量覆盖（FAMILY_BASE_URL_ENV）。这些行为一旦落在错误端点上，
 * 代价是把 A 厂商的密钥发给 B 端点、或更新密钥时清掉另一端的正确凭证。因此 id 前缀
 * （gpt-* / kimi-* / deepseek-* 等命名习惯）不作为归族证据：自建网关给模型起任意名字都很
 * 常见，凭 id 归族会让「OpenAI 的 key 发给第三方网关」变成静默行为。端点认不出时一律
 * unknown，由调用方按端点 host 隔离（credentialGroup）。内置清单全部使用官方端点，
 * 不受影响；协议级特例（如 DeepSeek 兼容网关的推理内容回放）改由 chatCapabilities 显式声明。
 *
 * 顺序敏感：先认厂商专属域，最后才落到 openai.com 的宽泛匹配。各家 OpenAI 兼容端点里
 * 含 'openai' 字样（如 Gemini 的 `/v1beta/openai/`）但不含 'openai.com'，不会被误吞。
 * 唯一的 id 例外是精确等于 'ollama'：那是内置条目的本名而非命名模式，且 Ollama 免密钥，
 * 归族不产生凭证副作用，端点换端口后仍能被识别为本地 Ollama。
 */
export function detectProviderFamily(profile: ModelProfile): ProviderFamily {
  const base = (profile.baseURL || '').toLowerCase();

  if (base.includes('deepseek')) return 'deepseek';
  if (base.includes('anthropic.com')) return 'anthropic';
  if (base.includes('generativelanguage.googleapis.com')) return 'google';
  if (base.includes('moonshot')) return 'moonshot';
  if (base.includes('bigmodel.cn')) return 'zhipu';
  if (base.includes('aliyuncs.com')) return 'qwen';
  if (base.includes('11434') || profile.id.toLowerCase() === 'ollama') return 'ollama';
  if (base.includes('openai.com')) return 'openai';
  return 'unknown';
}

const FAMILY_KEY_ENV: Partial<Record<ProviderFamily, string>> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GEMINI_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  qwen: 'DASHSCOPE_API_KEY',
  moonshot: 'MOONSHOT_API_KEY',
  zhipu: 'ZHIPU_API_KEY',
};

const FAMILY_BASE_URL_ENV: Partial<Record<ProviderFamily, string>> = {
  openai: 'OPENAI_BASE_URL',
  deepseek: 'DEEPSEEK_BASE_URL',
};

function normalizeProjectPath(projectPath: string): string {
  const absolute = path.resolve(projectPath);
  return fs.realpathSync.native(absolute);
}

function pathsEqual(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? path.normalize(left).toLowerCase() === path.normalize(right).toLowerCase()
    : path.normalize(left) === path.normalize(right);
}

/** 信任匹配真实项目根的完整路径；信任子目录或父目录均不自动授权其他根。 */
export function isProjectTrusted(settings: UserSettings, projectPath: string): boolean {
  let canonical: string;
  try {
    canonical = normalizeProjectPath(projectPath);
  } catch {
    canonical = path.resolve(projectPath);
  }
  return (settings.trustedProjects ?? []).some((trusted) => {
    let normalized = trusted;
    try {
      normalized = normalizeProjectPath(trusted);
    } catch {
      normalized = path.resolve(trusted);
    }
    return pathsEqual(normalized, canonical);
  });
}

function mergeSettings(
  base: UserSettings,
  incoming: Partial<UserSettings>,
  allowTrustedProjects: boolean,
): UserSettings {
  validateSkillSettings(incoming.skills);
  if (
    !allowTrustedProjects &&
    (incoming.permissionRules !== undefined ||
      incoming.permissionMode !== undefined ||
      incoming.shell !== undefined)
  ) {
    throw new InvalidPermissionSettings(
      'Project settings cannot define permission or shell execution fields',
    );
  }
  if (allowTrustedProjects) {
    if (incoming.permissionRules !== undefined) {
      if (!Array.isArray(incoming.permissionRules))
        throw new InvalidPermissionSettings('permissionRules must be an array');
      try {
        validatePermissionRules(incoming.permissionRules);
      } catch (error: unknown) {
        throw new InvalidPermissionSettings((error as Error).message);
      }
    }
    if (
      incoming.permissionMode !== undefined &&
      !['Approval', 'Plan', 'Auto', 'FullAccess'].includes(incoming.permissionMode)
    ) {
      throw new InvalidPermissionSettings('Invalid permissionMode');
    }
    if (
      incoming.shell?.preference !== undefined &&
      !isValidShellPreference(incoming.shell.preference)
    ) {
      throw new InvalidPermissionSettings('Invalid shell.preference');
    }
  }
  const profilesMap = new Map<string, ModelProfile>();
  for (const p of base.profiles) profilesMap.set(p.id, p);
  if (Array.isArray(incoming.profiles)) {
    for (const p of incoming.profiles) {
      const inherited = profilesMap.get(p.id);
      const effective = inherited
        ? {
            ...inherited,
            ...p,
            maxOutputTokens:
              p.maxOutputTokens === undefined ? inherited.maxOutputTokens : p.maxOutputTokens,
            supportsVision:
              p.supportsVision === undefined ? inherited.supportsVision : p.supportsVision,
            pricing: p.pricing === undefined ? inherited.pricing : p.pricing,
          }
        : p;
      // 既有窗口错误仍只剔除条目；新预算/协议/能力错误必须失败，禁止静默继承高预算。
      try {
        validateProfileContextWindows([effective]);
      } catch (error: unknown) {
        if (error instanceof InvalidModelSettings) throw error;
        console.warn(
          `[kapibala] Ignoring model profile '${p.id}' with invalid contextWindow: ${(error as Error).message}`,
        );
        continue;
      }
      profilesMap.set(p.id, effective);
    }
  }

  return {
    $schema: incoming.$schema ?? base.$schema,
    defaultModel: incoming.defaultModel ?? base.defaultModel,
    // 浅合并各路由字段：只配 planning 时不应丢掉 base 里已有的 execution/summary/fast
    modelRouting: incoming.modelRouting
      ? { ...base.modelRouting, ...incoming.modelRouting }
      : base.modelRouting,
    profiles: Array.from(profilesMap.values()),
    skills:
      incoming.skills || base.skills
        ? {
            enabled: (base.skills?.enabled ?? true) && (incoming.skills?.enabled ?? true),
            disabled: [
              ...new Set([...(base.skills?.disabled ?? []), ...(incoming.skills?.disabled ?? [])]),
            ],
          }
        : undefined,
    disabledPlugins:
      incoming.disabledPlugins || base.disabledPlugins
        ? [
            ...new Set([
              ...(base.disabledPlugins ?? []),
              ...(Array.isArray(incoming.disabledPlugins)
                ? incoming.disabledPlugins.filter((id): id is string => typeof id === 'string')
                : []),
            ]),
          ]
        : undefined,
    // 不把 base 的版本号当作「已升级」：老配置里缺这个字段时必须继续显示为待升级，
    // 否则迁移判定的触发条件会被默认值抹平，目录永远升不上去。
    builtinCatalogVersion: incoming.builtinCatalogVersion,
    trustedProjects:
      allowTrustedProjects && Array.isArray(incoming.trustedProjects)
        ? incoming.trustedProjects.filter((value): value is string => typeof value === 'string')
        : base.trustedProjects,
    permissionMode: allowTrustedProjects
      ? (incoming.permissionMode ?? base.permissionMode)
      : base.permissionMode,
    permissionRules: allowTrustedProjects
      ? (incoming.permissionRules ?? base.permissionRules)
      : base.permissionRules,
    shell: allowTrustedProjects
      ? incoming.shell || base.shell
        ? { ...base.shell, ...incoming.shell }
        : undefined
      : base.shell,
  };
}

class InvalidPermissionSettings extends Error {}
class InvalidModelSettings extends Error {}

/** 非法技能配置必须中止加载和写回，避免类型错误静默解除禁用约束。 */
function validateSkillSettings(value: UserSettings['skills']): void {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new InvalidPermissionSettings('skills must be an object');
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean')
    throw new InvalidPermissionSettings('skills.enabled must be a boolean');
  if (
    value.disabled !== undefined &&
    (!Array.isArray(value.disabled) ||
      value.disabled.some(
        (name) =>
          typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64,
      ))
  )
    throw new InvalidPermissionSettings('skills.disabled must contain valid skill names');
}

/** 具名解释器或用户显式提供的解释器可执行文件全路径。 */
function isValidShellPreference(value: string): boolean {
  return (
    ['auto', 'bash', 'wsl', 'pwsh', 'powershell'].includes(value) ||
    /[\\/]/.test(value) ||
    value.toLowerCase().endsWith('.exe')
  );
}

/** 新协议、预算和端点能力配置非法时必须中止加载，不能剔除用户覆盖后改用内置值。 */
function validateProfileExtensions(profile: ModelProfile): void {
  const invalid = (field: string): never => {
    throw new InvalidModelSettings(`Invalid ${field} for model profile '${profile.id}'`);
  };
  if (
    profile.maxOutputTokens !== undefined &&
    (!Number.isSafeInteger(profile.maxOutputTokens) || profile.maxOutputTokens <= 0)
  )
    invalid('maxOutputTokens');
  if (!['openai-compatible', 'anthropic', 'openai-responses'].includes(profile.provider))
    invalid('provider');
  // 自定义厂商名只做展示与分组，长度上限避免把整段文本塞进侧栏；空串按未填写处理。
  if (
    profile.vendorName !== undefined &&
    (typeof profile.vendorName !== 'string' || profile.vendorName.length > 64)
  )
    invalid('vendorName');
  // 停用态是用户可覆盖的可用性开关：只允许布尔，避免 "false" 这类字符串被当成真值。
  if (profile.disabled !== undefined && typeof profile.disabled !== 'boolean') invalid('disabled');
  if (profile.supportsVision !== undefined && typeof profile.supportsVision !== 'boolean')
    invalid('supportsVision');
  if (profile.pricing !== undefined) {
    const pricing = profile.pricing;
    if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) invalid('pricing');
    const allowedPricingKeys = [
      'currency',
      'inputPerMillion',
      'outputPerMillion',
      'cacheReadPerMillion',
      'cacheWritePerMillion',
    ];
    if (Object.keys(pricing).some((key) => !allowedPricingKeys.includes(key))) invalid('pricing');
    if (pricing.currency !== 'CNY' && pricing.currency !== 'USD') invalid('pricing.currency');
    for (const rateField of ['inputPerMillion', 'outputPerMillion'] as const) {
      const rate = pricing[rateField];
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0)
        invalid(`pricing.${rateField}`);
    }
    for (const optRate of ['cacheReadPerMillion', 'cacheWritePerMillion'] as const) {
      const rate = pricing[optRate];
      if (rate !== undefined && (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0))
        invalid(`pricing.${optRate}`);
    }
  }
  if (profile.chatCapabilities !== undefined) {
    const capabilities = profile.chatCapabilities;
    if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities))
      invalid('chatCapabilities');
    const booleans = [
      'supportsStreamingUsage',
      'supportsTemperature',
      'requiresDone',
      'replayReasoningContent',
    ] as const;
    if (Object.keys(capabilities).some((field) => !['maxTokensField', ...booleans].includes(field)))
      invalid('chatCapabilities');
    if (
      capabilities.maxTokensField !== undefined &&
      !['max_tokens', 'max_completion_tokens'].includes(capabilities.maxTokensField)
    )
      invalid('chatCapabilities.maxTokensField');
    for (const field of booleans)
      if (capabilities[field] !== undefined && typeof capabilities[field] !== 'boolean')
        invalid(`chatCapabilities.${field}`);
  }
}

/** 配置进入运行时前统一校验窗口及显式扩展；新扩展错误不能按旧窗口宽容规则过滤。 */
function validateProfileContextWindows(profiles: ModelProfile[]): void {
  for (const profile of profiles) {
    validateProfileExtensions(profile);
    try {
      resolveContextWindow(profile.contextWindow);
    } catch (error: unknown) {
      throw new Error(
        `Invalid contextWindow for model profile '${profile.id}': ${(error as Error).message}`,
      );
    }
  }
}
