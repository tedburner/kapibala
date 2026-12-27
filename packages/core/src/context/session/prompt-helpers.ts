import type { CanonicalMessage, ToolResultBlock } from '../../types/index.js';
import { createMessageId } from '../history.js';
/** 把本地词法建议追加到最近一条含文本的 user 投影消息；不改系统提示词前缀。 */
export function appendSkillSuggestion(
  messages: readonly CanonicalMessage[],
  text: string,
): CanonicalMessage[] {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== 'user') continue;
    if (!message.content.some((block) => block.type === 'text')) continue;
    return messages.map((item, position) =>
      position === index
        ? {
            ...item,
            content: [...item.content, { type: 'text', text }],
          }
        : item,
    );
  }
  return [...messages];
}

/** 渲染紧凑技能建议块；正文不加载，只提示模型可按需调用 load_skill。 */
export function renderSkillSuggestionBlock(
  skills: ReadonlyArray<{ name: string; description: string }>,
): string {
  const lines = skills.map((skill) => `- ${skill.name}: ${skill.description}`);
  return `<suggested-skills>\nPotentially relevant skills (local lexical match; not loaded):\n${lines.join('\n')}\nCall load_skill(name) only when the current task actually needs one of them.\n</suggested-skills>`;
}

/** 在隔离副本中闭合父工具调用；保留请求前缀，不带入父轮在途或已提交的真实结果。 */
export function forkHistory(
  prefix: readonly CanonicalMessage[],
  assistant: CanonicalMessage,
): CanonicalMessage[] {
  const results: ToolResultBlock[] = assistant.content
    .filter((block) => block.type === 'tool_use')
    .map((block) => ({
      type: 'tool_result',
      toolUseId: block.id,
      content: 'Fork started — processing in background',
      isError: false,
    }));
  return [
    ...structuredClone([...prefix, assistant]),
    {
      id: createMessageId(),
      role: 'tool',
      content: results,
      timestamp: Date.now(),
      state: 'completed',
    },
  ];
}
