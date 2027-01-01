import { type CanonicalMessage, formatImageTextPlaceholder } from '@kiturone/kapibala';
import type { JsonValue } from '../protocol/index.js';
import type { ViewTurnMeta } from '../view-model/index.js';
import { BUILTIN_PROFILES, type UserSettings } from './settings.js';
import { formatToolDetail } from './ui/tool-presentation.js';

const NON_DEFAULT_ROLE_LABELS: Readonly<Record<string, string>> = {
  planning: '规划',
  execution: '执行',
  fast: '快速',
};

/** 从已落盘的模型身份生成轮次标签，保留已删除配置的原始 ID。 */
export function resolveLocalTurnMeta(
  modelId: string,
  modelRole: string | undefined,
  settings: Pick<UserSettings, 'profiles'>,
): ViewTurnMeta {
  const matched =
    settings.profiles.find((item) => item.id === modelId) ??
    BUILTIN_PROFILES.find((item) => item.id === modelId);
  const roleLabel =
    modelRole && modelRole !== 'default' ? NON_DEFAULT_ROLE_LABELS[modelRole] : undefined;
  return {
    modelLabel: matched?.name ?? modelId,
    ...(matched?.supportsThinking ? { effortLabel: '深度思考' } : {}),
    ...(roleLabel ? { modeLabel: roleLabel } : {}),
  };
}

/** 只返回脱敏的展示块，禁止将工具参数和二进制附件透传到历史视图。 */
export function publicHistory(
  history: CanonicalMessage[],
  redact: (text: string) => string,
): JsonValue[] {
  return history.map((message, index) => ({
    id: message.id ?? `legacy:${index}`,
    role: message.role,
    state: message.state ?? 'completed',
    blocks: message.content.flatMap((block) => {
      if (block.type === 'text') return [{ kind: 'text', text: redact(block.text) }];
      if (block.type === 'thinking') return [{ kind: 'thinking', text: redact(block.thinking) }];
      if (block.type === 'tool_result')
        return [{ kind: 'tool_result', text: redact(formatToolDetail(block.content)) }];
      if (block.type === 'tool_use') return [{ kind: 'tool_use', text: block.name }];
      if (block.type === 'image')
        return [{ kind: 'text', text: redact(formatImageTextPlaceholder(block)) }];
      return [];
    }),
  }));
}
