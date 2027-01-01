import { type BotRequests, type BotResults, botResults, botSelectors } from './bots.js';
import { object } from './object-schema.js';
import { type SwarmRequests, type SwarmResults, swarmResults, swarmSelectors } from './swarm.js';
import type { SessionControl } from './types.js';
/** 所有操作按当前控制代际解析项目，不接受客户端传入文件路径。 */
export interface ProjectRequests extends SwarmRequests, BotRequests {
  'session/setPermissionMode': SessionControl & { permissionMode: 'plan' | 'default' };
  'boards/list': SessionControl;
  'lsp/diagnosticsGet': SessionControl;
  'memory/indexStats': SessionControl;
  'memory/indexRebuild': SessionControl;
}
type Stats = { sessionCount: number; turnCount: number; noteCount: number };
/** 本地协议只返回有界投影。计划审批沿用 question 的交互通道。 */
export interface ProjectResults extends SwarmResults, BotResults {
  'session/setPermissionMode': { permissionMode: 'plan' | 'default' };
  'boards/list': { items: { id: string; name: string; availableWipSlots: number }[] };
  'lsp/diagnosticsGet': {
    errorCount: number;
    warningCount: number;
    items: { file: string; line: number; column: number; message: string }[];
  };
  'memory/indexStats': Stats;
  'memory/indexRebuild': Stats;
}
const count = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const text = { type: 'string', maxLength: 512 } as const;
const stats = object({ sessionCount: count, turnCount: count, noteCount: count });
/** 不返回执行根、数据库文件名或服务进程参数。 */
export const projectResults = {
  ...botResults,
  ...swarmResults,
  'session/setPermissionMode': object({
    permissionMode: { type: 'string', enum: ['plan', 'default'] },
  }),
  'boards/list': object({
    items: {
      type: 'array',
      maxItems: 100,
      items: object({ id: text, name: text, availableWipSlots: count }),
    },
  }),
  'lsp/diagnosticsGet': object({
    errorCount: count,
    warningCount: count,
    items: {
      type: 'array',
      maxItems: 200,
      items: object({ file: text, line: count, column: count, message: text }),
    },
  }),
  'memory/indexStats': stats,
  'memory/indexRebuild': stats,
} as const;
/** 固定映射使未协商旧客户端的响应保持原样。 */
export const projectSelectors = {
  ...botSelectors,
  ...swarmSelectors,
  'session/setPermissionMode': () => 'session/setPermissionMode' as const,
  'boards/list': () => 'boards/list' as const,
  'lsp/diagnosticsGet': () => 'lsp/diagnosticsGet' as const,
  'memory/indexStats': () => 'memory/indexStats' as const,
  'memory/indexRebuild': () => 'memory/indexRebuild' as const,
} as const;
