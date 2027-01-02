import { v0115HostApi } from '@kiturone/kapibala-host/internal';
import type { CommandDefinition } from './catalog.js';
import { TEAMS_COMMAND_DEFINITION } from './teams.js';

const { parseAdvisorInput, parseHandoffInput } = v0115HostApi;

const VALID_IMPORT_SOURCES = new Set(['claude', 'claude-code', 'codex']);

/** 校验 `/history import [--source claude|codex] [--id <externalId>]` 参数合法性。 */
export function validateHistoryImportArgs(args: string[]): string | undefined {
  for (let index = 1; index < args.length; index++) {
    const token = args[index]!;
    if (token === '--source') {
      const value = args[index + 1];
      if (!value || value.startsWith('--') || !VALID_IMPORT_SOURCES.has(value.toLowerCase())) {
        return '用法: /history import [--source claude|codex] [--id <externalId>]';
      }
      index++;
      continue;
    }
    if (token.startsWith('--source=')) {
      const value = token.slice('--source='.length).trim().toLowerCase();
      if (!VALID_IMPORT_SOURCES.has(value)) {
        return '用法: /history import [--source claude|codex] [--id <externalId>]';
      }
      continue;
    }
    if (token === '--id') {
      if (!args[index + 1] || args[index + 1]!.startsWith('--')) {
        return '用法: /history import [--source claude|codex] [--id <externalId>]';
      }
      index++;
      continue;
    }
    if (token.startsWith('--id=')) {
      if (!token.slice('--id='.length).trim()) {
        return '用法: /history import [--source claude|codex] [--id <externalId>]';
      }
      continue;
    }
    return '用法: /history import [--source claude|codex] [--id <externalId>]';
  }
  return undefined;
}

/** v0.1.15 新增协作流与余额查询斜杠命令定义集合。 */
export const V0115_COMMAND_DEFINITIONS: readonly CommandDefinition[] = [
  TEAMS_COMMAND_DEFINITION,
  {
    name: 'btw',
    interactionLevel: 'none',
    rawTail: true,
    usage: '/btw <问题>',
    description: '不中断主任务、不写入历史的单轮无工具旁路问询（复用 Prompt Cache）',
    group: 'session',
    mutates: () => false,
    validate: (args) => ((args[0] ?? '').trim() ? undefined : '用法: /btw <问题>'),
  },
  {
    name: 'advisor',
    interactionLevel: 'none',
    rawTail: true,
    usage: '/advisor [--model <id>] [--external <harness>] [--keep] <问题>',
    description: '拉起只读顾问模型提供异构视角二意见（可选 --keep 保留可续聊委派或 --external）',
    group: 'session',
    mutates: (args) => {
      const parsed = parseAdvisorInput(args[0] ?? '');
      return parsed.keep || Boolean(parsed.externalHarnessId);
    },
    validate: (args) => {
      const raw = (args[0] ?? '').trim();
      if (!raw) return '用法: /advisor [--model <id>] [--external <harness>] [--keep] <问题>';
      const parsed = parseAdvisorInput(raw);
      if (parsed.flagError) return parsed.flagError;
      return parsed.question
        ? undefined
        : '用法: /advisor [--model <id>] [--external <harness>] [--keep] <问题>';
    },
  },
  {
    name: 'handoff',
    interactionLevel: 'none',
    rawTail: true,
    usage:
      '/handoff [--model <id>] [--external <harness>] [--worktree[=<branch>]] [--branch <branch>] [补充说明]',
    description: '将当前会话浓缩为 8 段自包含交接简报并派发到全新独立会话',
    group: 'session',
    mutates: () => true,
    validate: (args) => {
      const parsed = parseHandoffInput(args[0] ?? '');
      return parsed.flagError;
    },
  },
  {
    name: 'balance',
    interactionLevel: 'none',
    usage: '/balance [--refresh]',
    description: '查询当前模型所属厂商的账户余额（DeepSeek / Moonshot / OpenRouter）',
    group: 'model',
    mutates: () => false,
    validate: (args) =>
      args.length === 0 || (args.length === 1 && args[0] === '--refresh')
        ? undefined
        : '用法: /balance [--refresh]',
  },
];
