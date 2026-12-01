import type { ModelProfile } from '../../models/index.js';

/**
 * 判断目标模型配置是否属于偏好 V4A 补丁语法（`apply_patch`）的 OpenAI GPT-5/6 模型族。
 *
 * 路由规则（019 §4.1）：
 * - `provider === 'openai-responses'` 的原生 Responses 协议端点，或 `modelName` 匹配 `gpt-5*` / `gpt-6*`；
 * - 显式排除开源权重 `gpt-oss` 系列（其训练分布偏好 `edit_file` / `multi_edit` JSON 字符串替换）。
 */
export function isPatchPreferredModel(
  profile?: Pick<ModelProfile, 'provider' | 'modelName'>,
): boolean {
  if (!profile) return false;
  if (/gpt-oss/i.test(profile.modelName)) return false;
  if (profile.provider === 'openai-responses') return true;
  return /^gpt-[56](?:$|[.-])/i.test(profile.modelName.trim());
}

/**
 * 按当前主任务 `ModelProfile` 动态裁剪向模型暴露的文件编辑工具集合，消除同类编辑工具并存带来的选择歧义与 Schema Token 浪费。
 *
 * 设计取舍：
 * - GPT-5/6 系列：暴露 `apply_patch` + `write_file`，隐藏 `edit_file` 与 `multi_edit`；
 * - 其余全部模型（Claude、DeepSeek、Gemini、Qwen、Kimi、GLM、Ollama、gpt-oss 及自定义端点）：暴露 `edit_file` + `multi_edit` + `write_file`，隐藏 `apply_patch`；
 * - 仅在构造 `ModelRequest.tools`、系统提示词 L2 清单及 `ContextInspector` 可见工具视图时过滤；`ToolExecutor` 注册表始终全量保留四项工具，确保会话中途切换模型后历史调用与在途重放 100% 兼容。
 */
export function filterToolsForModel<T extends { readonly name: string }>(
  tools: readonly T[],
  profile?: Pick<ModelProfile, 'provider' | 'modelName'>,
): T[] {
  const preferPatch = isPatchPreferredModel(profile);
  return tools.filter((tool) => {
    if (preferPatch) {
      return tool.name !== 'edit_file' && tool.name !== 'multi_edit';
    }
    return tool.name !== 'apply_patch';
  });
}
