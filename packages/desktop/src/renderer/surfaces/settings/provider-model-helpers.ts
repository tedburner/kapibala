import type { Output, ProfileDraft } from '../../../shared/contracts.js';
import { type ResolvedDesktopLocale, translateDesktop } from '../../../shared/i18n/index.js';
import { type SettingsModelProfile, withSettingsWatchdog } from './settings-helpers.js';

/** 上下文窗口容量快捷预设刻度（点击写入数值，仍允许手工输入任意正整数）。 */
export const CONTEXT_WINDOW_PRESETS = [128_000, 256_000, 500_000, 1_000_000] as const;

/** 最大输出 Token 容量快捷预设刻度。 */
export const OUTPUT_TOKEN_PRESETS = [8_000, 16_000, 32_000, 64_000] as const;

/** 将容量预设刻度格式化为 `128k` / `1M` 标签。 */
export function formatTokenPreset(tokens: number): string {
  return tokens >= 1_000_000 ? `${tokens / 1_000_000}M` : `${tokens / 1000}k`;
}

/** 将 `settings.listModels` 返回的稳定错误码翻成表单内可展示的本地化提示。 */
export function translateModelListError(
  error: unknown,
  locale: ResolvedDesktopLocale = 'zh-CN',
): string {
  const code = error instanceof Error ? error.message : '';
  if (code === 'MODEL_LIST_TIMEOUT' || code === 'REQUEST_TIMEOUT') {
    return translateDesktop(locale, 'providers.listTimeout');
  }
  if (code === 'MODEL_LIST_UNAVAILABLE') {
    return translateDesktop(locale, 'providers.listDenied');
  }
  if (code === 'MODEL_LIST_INVALID') {
    return translateDesktop(locale, 'providers.listInvalid');
  }
  return code || translateDesktop(locale, 'providers.listError');
}

/** 归一化端点 Base URL（去首尾空白与尾部斜杠），用于匹配同端点已有模型。 */
export function normalizeEndpointUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** 筛出与当前协议、Base URL 完全匹配的全局自定义模型列表。 */
export function findSameEndpointModels(
  models: readonly SettingsModelProfile[],
  provider: string,
  baseURL: string,
): readonly SettingsModelProfile[] {
  const targetUrl = normalizeEndpointUrl(baseURL);
  if (!targetUrl) return [];
  return models.filter(
    (item) =>
      item.scope === 'global' &&
      !item.builtin &&
      item.provider === provider &&
      normalizeEndpointUrl(item.baseURL) === targetUrl,
  );
}

/** 计算拉取 `/models` 后的初始勾选集合：优先回显同端点已启用模型，其次当前草稿模型名，单模型端点自动选中。 */
export function resolveInitialProbedSelection(
  probedModels: readonly string[],
  sameEndpointModels: readonly SettingsModelProfile[],
  draftModelName: string,
): readonly string[] {
  const enabledNames = sameEndpointModels
    .filter((item) => !item.disabled)
    .map((item) => item.modelName);
  if (enabledNames.length > 0) return enabledNames;
  const trimmed = draftModelName.trim();
  if (trimmed) return [trimmed];
  return probedModels.length === 1 ? [probedModels[0]!] : [];
}

/** 按当前表单草稿与勾选模型列表组装 `settings.saveProfiles` 批量草稿数组（保留同端点已有 id 与显示名）。 */
export function buildBatchProfileDrafts(
  draft: ProfileDraft,
  selectedModels: readonly string[],
  sameEndpointModels: readonly SettingsModelProfile[],
  hasNewApiKey: boolean,
): ProfileDraft[] {
  const baseURL = draft.baseURL.trim();
  const vendorName = draft.vendorName?.trim() || undefined;
  const apiKeyEnv = hasNewApiKey ? 'CUSTOM_API_KEY' : draft.apiKeyEnv;
  const matchedByModel = new Map(sameEndpointModels.map((item) => [item.modelName, item]));
  return selectedModels.map((modelId) => {
    const existing = matchedByModel.get(modelId);
    const customDisplayName =
      selectedModels.length === 1 && draft.name.trim() ? draft.name.trim() : undefined;
    return {
      id: existing?.id ?? `custom-${crypto.randomUUID().slice(0, 8)}`,
      name: customDisplayName ?? existing?.name ?? modelId,
      provider: draft.provider,
      modelName: modelId,
      baseURL,
      apiKeyEnv: existing?.apiKeyEnv ?? apiKeyEnv,
      vendorName,
      disabled: false,
      contextWindow: draft.contextWindow ?? existing?.contextWindow,
      maxOutputTokens: draft.maxOutputTokens ?? existing?.maxOutputTokens,
      supportsThinking: draft.supportsThinking ?? existing?.supportsThinking,
    };
  });
}

/** 将批量保存统计转换为简洁的本地化结果提示。 */
export function formatBatchSaveNotice(
  summary: {
    readonly addedCount: number;
    readonly enabledCount: number;
    readonly disabledCount: number;
  },
  selectedCount: number,
  locale: ResolvedDesktopLocale = 'zh-CN',
): string {
  const parts = [
    summary.addedCount &&
      translateDesktop(locale, 'providers.addedCount', { count: summary.addedCount }),
    summary.enabledCount &&
      translateDesktop(locale, 'providers.enabledCount', { count: summary.enabledCount }),
    summary.disabledCount &&
      translateDesktop(locale, 'providers.disabledCount', { count: summary.disabledCount }),
  ].filter(Boolean);
  if (parts.length) return locale === 'en' ? parts.join(' · ') : `已${parts.join('，')}。`;
  return selectedCount > 1
    ? translateDesktop(locale, 'providers.savedCount', { count: selectedCount })
    : translateDesktop(locale, 'providers.saved');
}

/** 表单提交参数：由 `ProviderModelModal` 收集后交由 `persistProviderModelForm` 统一走单条或批量落盘。 */
export interface PersistProviderModelInput {
  readonly locale?: ResolvedDesktopLocale;
  readonly customMode: boolean;
  readonly multiSelectActive: boolean;
  readonly draft: ProfileDraft;
  readonly selectedModels: readonly string[];
  readonly sameEndpointModels: readonly SettingsModelProfile[];
  readonly disableIds: readonly string[];
  readonly apiKey?: string;
  readonly editingModel?: SettingsModelProfile;
}

/**
 * 统一执行模型表单落盘：多选变更走 `settings.saveProfiles` 原子批量事务，
 * 单模型编辑走 `settings.saveProfile` 并在端点变更触发 `SAVE_AS_NEW_PROFILE` 时自动另存新条目。
 */
export async function persistProviderModelForm(
  input: PersistProviderModelInput,
): Promise<{ readonly saved: SettingsModelProfile | undefined; readonly noticeText: string }> {
  const {
    locale = 'zh-CN',
    customMode,
    multiSelectActive,
    draft,
    selectedModels,
    sameEndpointModels,
    disableIds,
    apiKey,
    editingModel,
  } = input;
  const useBatchSave =
    customMode &&
    multiSelectActive &&
    !(
      selectedModels.length === 1 &&
      disableIds.length === 0 &&
      editingModel &&
      selectedModels[0] === editingModel.modelName
    );

  if (useBatchSave) {
    const profiles = buildBatchProfileDrafts(
      draft,
      selectedModels,
      sameEndpointModels,
      Boolean(apiKey),
    );
    const result = await withSettingsWatchdog(
      window.kapibala.settings.saveProfiles({
        profiles,
        disableIds: disableIds.length > 0 ? [...disableIds] : undefined,
        apiKey,
      }),
      translateDesktop(locale, 'providers.saveTimeout'),
    );
    return {
      saved: result.profiles[0] ?? editingModel,
      noticeText: formatBatchSaveNotice(result, selectedModels.length, locale),
    };
  }

  const resolvedModelName =
    multiSelectActive && selectedModels[0] ? selectedModels[0] : draft.modelName.trim();
  const target: ProfileDraft = {
    ...draft,
    name: draft.name.trim() || resolvedModelName,
    modelName: resolvedModelName,
    baseURL: draft.baseURL.trim(),
    vendorName: draft.vendorName?.trim() || undefined,
    apiKeyEnv: customMode && apiKey ? 'CUSTOM_API_KEY' : draft.apiKeyEnv,
  };
  let saved: Output<'settings.saveProfile'>;
  let savedAsNew = false;
  try {
    saved = await withSettingsWatchdog(
      window.kapibala.settings.saveProfile({
        profile: target,
        apiKey,
        editId: editingModel?.id,
      }),
      translateDesktop(locale, 'providers.saveTimeout'),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === 'SAVE_AS_NEW_PROFILE' &&
      customMode &&
      editingModel
    ) {
      savedAsNew = true;
      saved = await withSettingsWatchdog(
        window.kapibala.settings.saveProfile({
          profile: { ...target, id: `custom-${crypto.randomUUID().slice(0, 8)}` },
          apiKey,
        }),
        translateDesktop(locale, 'providers.saveTimeout'),
      );
    } else {
      throw error;
    }
  }
  return {
    saved: saved.profile,
    noticeText: savedAsNew
      ? translateDesktop(locale, 'providers.savedNew')
      : translateDesktop(locale, 'providers.saved'),
  };
}
