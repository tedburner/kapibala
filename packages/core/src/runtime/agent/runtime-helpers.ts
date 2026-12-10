import { createHash } from 'node:crypto';
import type { PrimaryModelRole } from '../../models/router.js';
import {
  type AgentTaskRecord,
  type SendAgentParams,
  type SpawnAgentParams,
  isTerminalTaskStatus,
} from './types.js';

/** 内存中保留的已终结任务上限，防止长驻守护进程任务表无界增长。 */
export const MAX_RETAINED_TERMINAL_TASKS = 500;

/** 内存中保留的幂等请求索引上限，防止长驻守护进程请求缓存无界增长。 */
export const MAX_RETAINED_IDEMPOTENT_REQUESTS = 500;

/**
 * 向有界 `Map` 写入键值并在超出 `limit` 时按插入序淘汰最旧条目。
 *
 * 前置约束：`limit` 须为正整数；当 `limit <= 0` 时调用后映射会被清空。
 */
export function recordBoundedEntry<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * 按上限淘汰最旧的已终结子代理任务，并同步回收已无存活记录的任务树累计计数，防止长驻进程内存泄漏。
 *
 * 设计取舍与约束：
 * - 仅淘汰已进入终态（`isTerminalTaskStatus`）的记录，绝不驱逐活跃或等待后代中的任务；
 * - 仅当某任务树活跃槽位归零且 `tasks` 中再无该树引用时，才清理 `treeActiveCounts` / `treeTotalCounts`。
 */
export function evictStaleTerminalTasks(params: {
  readonly tasks: Map<string, AgentTaskRecord>;
  readonly runnerContexts: Map<string, unknown>;
  readonly terminalFinalizedGeneration: Map<string, number>;
  readonly treeActiveCounts: Map<string, number>;
  readonly treeTotalCounts: Map<string, number>;
  readonly limit?: number;
}): void {
  const limit = params.limit ?? MAX_RETAINED_TERMINAL_TASKS;
  if (params.tasks.size <= limit) return;
  const evictedRoots = new Set<string>();
  for (const [id, record] of params.tasks) {
    if (params.tasks.size <= limit) break;
    if (!isTerminalTaskStatus(record.status)) continue;
    params.tasks.delete(id);
    params.runnerContexts.delete(id);
    params.terminalFinalizedGeneration.delete(id);
    evictedRoots.add(record.origin.rootTaskId);
  }
  if (evictedRoots.size === 0) return;
  for (const rootId of evictedRoots) {
    if ((params.treeActiveCounts.get(rootId) ?? 0) > 0) continue;
    let stillReferenced = false;
    for (const task of params.tasks.values()) {
      if (task.origin.rootTaskId === rootId) {
        stillReferenced = true;
        break;
      }
    }
    if (!stillReferenced) {
      params.treeActiveCounts.delete(rootId);
      params.treeTotalCounts.delete(rootId);
    }
  }
}

/**
 * 生成参数签名：字段顺序固定的规范化对象再取 sha256。
 *
 * 约束：只用于「同 requestId 是否同参」判定，不作为安全凭证；
 * 未给出的可选参数统一写成显式默认值，避免 undefined 与缺省值被判成不同派发。
 */
function buildRequestSignature(normalized: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/** 场景角色集合；代理声明 model 时可复用同一路由槽位而非已启用 profile。 */
const PRIMARY_MODEL_ROLES = new Set<PrimaryModelRole>(['default', 'planning', 'execution', 'fast']);

/** 判断字符串是否为模型路由支持的一级场景角色名。 */
export function isPrimaryModelRole(value: string): value is PrimaryModelRole {
  return PRIMARY_MODEL_ROLES.has(value as PrimaryModelRole);
}

/**
 * 计算 `spawn_agent` 的规范化参数签名，用于同 `requestId` 重放时的同参校验。
 *
 * 约束：`description` 与 `prompt` 去除首尾空白后参与签名，可选字段补齐显式默认值。
 */
export function spawnRequestSignature(params: SpawnAgentParams): string {
  return buildRequestSignature({
    description: params.description?.trim() ?? '',
    prompt: params.prompt?.trim() ?? '',
    role: params.role ?? '',
    agent: params.agent ?? '',
    forkContext: params.forkContext === true,
    omitProjectInstructions: params.omitProjectInstructions ?? null,
    allowedTools: params.allowedTools ?? [],
    cwd: params.cwd ?? '',
    isolation: params.isolation ?? 'inherit',
    mode: params.mode ?? 'ephemeral',
    modelOverride: params.modelOverride ?? '',
    maxSteps: params.limits?.maxSteps ?? null,
    timeoutMs: params.limits?.timeoutMs ?? null,
  });
}

/**
 * 计算 `send_agent` 的规范化参数签名：由目标 `agentId` 与去首尾空白后的新一轮 `prompt` 共同决定幂等身份。
 */
export function resumeRequestSignature(params: SendAgentParams): string {
  return buildRequestSignature({
    agentId: params.agentId,
    prompt: params.prompt?.trim() ?? '',
  });
}

/**
 * 挂起等待下一次状态变更通知或 `AbortSignal` 取消，唤醒后自动清理双向监听防止内存泄漏。
 *
 * 前置约束：若调用时 `signal.aborted` 已为 `true`，立即返回已兑现的 Promise，不登记监听器。
 */
export function waitForListenerOrAbort(
  listeners: Set<() => void>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const cleanup = () => {
      listeners.delete(onStateChange);
      signal.removeEventListener('abort', onAbort);
    };
    const onStateChange = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      resolve();
    };
    listeners.add(onStateChange);
    signal.addEventListener('abort', onAbort);
  });
}
