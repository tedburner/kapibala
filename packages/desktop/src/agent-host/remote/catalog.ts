import { createHash } from 'node:crypto';
import { createModelBinding, loadSettings } from '@kiturone/kapibala-host/internal';
import type { ModelListResult } from '@kiturone/kapibala-protocol/remote';
import type { z } from 'zod';
import type { SettingsService } from '../settings-service.js';
import type { Workspaces } from '../workspaces.js';

/** 目录结果形状直接沿用协议 schema 的推断类型，避免两处字段漂移。 */
export type RemoteModelCatalog = z.infer<typeof ModelListResult>;

/** 单轮模型绑定的宿主内部形状；只在进程内传递，不进入 wire 或持久化。 */
type TurnModelBinding = ReturnType<typeof createModelBinding>;

/**
 * 解析一次运行专用的模型绑定。
 * 前置约束：只在会话运行锁内调用；`modelId` 必须来自当前工作区的远程目录投影。
 * 失败边界：模型不存在、已停用或缺少可用凭据时抛 MODEL_UNAVAILABLE，绝不回退到会话默认模型。
 * 设计取舍：绑定只活一轮——不写回全局设置，也不改写会话的角色配置，因此下一轮本地发送仍读取原有设置。
 */
export function resolveTurnBinding(
  settings: SettingsService,
  workspaces: Workspaces,
  workspaceId: string,
  modelId: string,
  expectedRevision?: string,
): TurnModelBinding {
  const catalog = modelCatalog(settings, workspaceId);
  if (expectedRevision !== catalog.revision) throw new Error('CATALOG_STALE');
  if (!catalog.models.some((item) => item.id === modelId)) throw new Error('MODEL_UNAVAILABLE');
  const workspace = workspaces.get(workspaceId, true);
  const loaded = loadSettings({
    homeDir: workspaces.home,
    cwd: workspace.root,
    includeProject: workspace.trusted,
  });
  const profile = loaded.settings.profiles.find((item) => item.id === modelId);
  if (!profile || profile.disabled === true) throw new Error('MODEL_UNAVAILABLE');
  try {
    return createModelBinding(profile, loaded.settings);
  } catch {
    throw new Error('MODEL_UNAVAILABLE');
  }
}

/**
 * 从当前工作区生效设置派生远程模型目录。
 * 前置约束：当前仅投影已启用（`disabled !== true`）的模型，停用项与项目级只读项按同一规则过滤；
 *   后续引入非文本输入模型时在此补充输入模态过滤。
 * 设计取舍：`revision` 取白名单投影的规范 JSON 摘要，而不是配置文件哈希——
 *   密文、密钥与端点变化不应让远端目录失效，而模型下架或改名必须让它变化。
 *   条目按稳定 ID 排序，保证同一投影在重启前后得到同一修订号。
 */
export function modelCatalog(settings: SettingsService, workspaceId: string): RemoteModelCatalog {
  const read = settings.read(workspaceId);
  const models = read.profiles
    .filter((profile) => profile.disabled !== true)
    .map((profile) => ({
      id: profile.id,
      name: profile.name,
      ...(profile.modelName ? { modelName: profile.modelName } : {}),
      ...(profile.providerKey ? { providerKey: profile.providerKey } : {}),
      ...(profile.vendorName ? { vendorName: profile.vendorName } : {}),
      ...(profile.supportsVision ? { supportsVision: true } : {}),
      ...(profile.supportsThinking ? { supportsThinking: true } : {}),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const usedProviders = new Set(
    models.map((item) => item.providerKey).filter((key): key is string => Boolean(key)),
  );
  const providers = (read.providers ?? [])
    .filter((provider) => usedProviders.has(provider.key))
    .map((provider) => ({ key: provider.key, name: provider.name }));
  const defaultModelId = models.some((item) => item.id === read.defaultModel)
    ? read.defaultModel
    : undefined;
  const revision = createHash('sha256')
    .update(JSON.stringify({ defaultModelId: defaultModelId ?? null, models }))
    .digest('hex');
  return {
    revision,
    ...(defaultModelId ? { defaultModelId } : {}),
    models,
    ...(providers.length > 0 ? { providers } : {}),
  };
}
