import { createHash } from 'node:crypto';
import type { CanonicalMessage, ModelRequest } from '../types/index.js';
import { stableSerialize } from './budget.js';
import { type InteractionTerminal, indexInteractions } from './history.js';

/**
 * L1 可剪枝的内置工具白名单。
 *
 * 设计取舍：只读探测与可重读编辑类工具的成功结果都能从原始历史或磁盘重取，
 * 因此允许投影为紧凑存根；失败、未知结果与外部副作用不可重放，始终不在此列。
 */
export const PRUNABLE_TOOLS: readonly string[] = [
  'read_file',
  'run_command',
  'grep',
  'glob',
  'web_fetch',
  'edit_file',
  'multi_edit',
  'apply_patch',
];

/** 单条 L1 剪枝目标，按 `messageId` + `toolCallId` 与 `sourceDigest` 锁定原始工具结果。 */
export interface PruningTarget {
  messageId: string;
  toolCallId: string;
  sourceDigest: string;
  description: string;
}

/** 单次提交的 L1 剪枝链节点；在同一检查点内通过 `previousPruningId` 串成线性链。 */
export interface PruningState {
  id: string;
  baseCheckpointId: string | null;
  previousPruningId: string | null;
  policyVersion: number;
  targets: PruningTarget[];
  timestamp: number;
}

const digest = (value: unknown): string =>
  createHash('sha256').update(stableSerialize(value)).digest('hex');

/** 从工具输入提取简短目标（路径/命令/URL 等）；超长截断，避免存根本身膨胀。 */
function toolTarget(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const record = input as Record<string, unknown>;
  for (const key of [
    'path',
    'file_path',
    'filePath',
    'command',
    'url',
    'query',
    'pattern',
    'target',
  ]) {
    const value = record[key];
    if (typeof value === 'string' && value.trim())
      return Array.from(value.trim().replace(/\s+/g, ' ')).slice(0, 160).join('');
  }
  return '';
}

/**
 * 摘要仅取代已覆盖消息的剪枝；保留未覆盖目标原来的记录身份，兼容已落盘的检查点内剪枝链。
 *
 * 前置约束：`firstKeptMessageId` 必须指向当前 `history` 中的保留起点消息；若找不到则不保留任何旧剪枝。
 */
export function retainPruningAfterCheckpoint(
  history: readonly CanonicalMessage[],
  firstKeptMessageId: string,
  pruning: readonly PruningState[],
): PruningState[] {
  if (pruning.length === 0) return [];
  const firstKept = history.findIndex((message) => message.id === firstKeptMessageId);
  const retainedIds = new Set(history.slice(firstKept).map((message) => message.id));
  const retained: PruningState[] = [];
  for (const record of pruning) {
    const targets = record.targets.filter((target) => retainedIds.has(target.messageId));
    if (!targets.length) continue;
    retained.push({ ...record, targets });
  }
  return retained;
}

/**
 * 扫描当前可剪枝前缀，计算本轮 L1 剪枝目标列表。
 *
 * 前置约束与失败边界：
 * - 仅成功完成旧轮次（`interaction.status === 'completed'`）中的白名单内置成功结果可剪枝；
 * - 失败或中断轮次、未在 `builtInTools` 登记的工具、以及存根长度不小于原正文（且无附件）的结果均跳过；
 * - 已存在于 `existingPruning` 中的 `(messageId, toolCallId)` 不会重复产出。
 */
export function computePruningTargets(params: {
  history: readonly CanonicalMessage[];
  eligible: ReadonlySet<string>;
  request: ModelRequest;
  existingPruning: readonly PruningState[];
  terminals: readonly InteractionTerminal[];
  builtInTools?: ReadonlySet<string>;
}): PruningTarget[] {
  const { history, eligible, request, existingPruning, terminals, builtInTools } = params;
  const existing = new Set<string>();
  for (const p of existingPruning) {
    for (const t of p.targets) {
      existing.add(`${t.messageId}:${t.toolCallId}`);
    }
  }
  const targets: PruningTarget[] = [];
  const completedIds = new Set<string>();
  for (const interaction of indexInteractions(history, terminals).interactions) {
    if (interaction.status === 'completed') {
      for (const id of interaction.messageIds) completedIds.add(id);
    }
  }
  if (!builtInTools || builtInTools.size === 0) return targets;

  const toolCallsById = new Map<
    string,
    Extract<CanonicalMessage['content'][number], { type: 'tool_use' }>
  >();
  for (const m of history) {
    if (m.role !== 'assistant') continue;
    for (const b of m.content) {
      if (b.type === 'tool_use') toolCallsById.set(b.id, b);
    }
  }

  const requestResultContents = new Map<string, Set<string>>();
  for (const m of request.messages) {
    for (const b of m.content) {
      if (b.type === 'tool_result') {
        let contents = requestResultContents.get(b.toolUseId);
        if (!contents) {
          contents = new Set();
          requestResultContents.set(b.toolUseId, contents);
        }
        contents.add(b.content);
      }
    }
  }

  for (const message of history) {
    if (!message.id || !eligible.has(message.id) || !completedIds.has(message.id)) continue;
    for (const block of message.content) {
      if (
        block.type !== 'tool_result' ||
        block.isError ||
        block.errorCode ||
        existing.has(`${message.id}:${block.toolUseId}`)
      )
        continue;
      const call = toolCallsById.get(block.toolUseId);
      if (
        !call ||
        call.source !== 'builtin' ||
        !PRUNABLE_TOOLS.includes(call.name) ||
        !builtInTools.has(call.name)
      )
        continue;
      const target = toolTarget(call.input);
      const description = `[已剪枝: ${call.name}${target ? ` ${target}` : ''} · 原 ${Array.from(block.content).length} 字符，可重读]`;
      const hasAttachments = Boolean(block.attachments?.length);
      if (!hasAttachments && Array.from(description).length >= Array.from(block.content).length)
        continue;
      // 合并后的 tool 视图可能继承首条结果的 ID，按调用 ID 定位而不改变事务顺序。
      if (!requestResultContents.get(block.toolUseId)?.has(block.content)) continue;
      targets.push({
        messageId: message.id,
        toolCallId: block.toolUseId,
        sourceDigest: digest({ call, result: block }),
        description,
      });
    }
  }
  return targets;
}

/**
 * 用候选剪枝描述替换请求中对应工具结果的正文并清空其附件，返回深拷贝后的新请求对象。
 *
 * 设计取舍：不修改原始 `request` 及工具事务顺序、失败标记与其它动态块，确保回退路径无副作用。
 */
export function applyPruningRequest(
  request: ModelRequest,
  targets: readonly PruningTarget[],
): ModelRequest {
  const targetByCallId = new Map<string, PruningTarget>();
  for (const target of targets) {
    targetByCallId.set(target.toolCallId, target);
  }
  return {
    ...request,
    messages: request.messages.map((m) => {
      const cloned = structuredClone(m);
      for (let i = 0; i < cloned.content.length; i++) {
        const b = cloned.content[i]!;
        if (b.type === 'tool_result') {
          const target = targetByCallId.get(b.toolUseId);
          if (target) {
            b.content = target.description;
            b.attachments = undefined;
          }
        }
      }
      return cloned;
    }),
  };
}

/**
 * 校验一条持久剪枝记录在当前历史与检查点上下文中是否仍然合法。
 *
 * 失败边界：策略版本、检查点前驱、`previousPruningId` 链尾、保护区范围、白名单工具及
 * `sourceDigest` 任一项不匹配（或解析抛异常）时均返回 `false`，防止篡改或过期的剪枝记录被错误回放。
 */
export function isValidPruningState(params: {
  history: readonly CanonicalMessage[];
  pruning: PruningState;
  policyVersion: number;
  baseCheckpointId: string | null;
  previousPruningId: string | null;
  terminals: readonly InteractionTerminal[];
  builtInTools?: ReadonlySet<string>;
}): boolean {
  const {
    history,
    pruning,
    policyVersion,
    baseCheckpointId,
    previousPruningId,
    terminals,
    builtInTools,
  } = params;
  try {
    if (
      pruning.policyVersion !== policyVersion ||
      typeof pruning.id !== 'string' ||
      !pruning.id ||
      !Array.isArray(pruning.targets) ||
      pruning.baseCheckpointId !== baseCheckpointId ||
      pruning.previousPruningId !== previousPruningId
    )
      return false;
    const index = indexInteractions(history, terminals);
    const protectedIds = new Set(index.protectedMessageIds);
    const completedIds = new Set<string>();
    for (const interaction of index.interactions) {
      if (interaction.status === 'completed') {
        for (const id of interaction.messageIds) completedIds.add(id);
      }
    }
    if (!builtInTools || builtInTools.size === 0) return false;
    const historyById = new Map<string, CanonicalMessage>();
    const toolCallsById = new Map<
      string,
      Extract<CanonicalMessage['content'][number], { type: 'tool_use' }>
    >();
    for (const m of history) {
      if (m.id) historyById.set(m.id, m);
      if (m.role === 'assistant') {
        for (const b of m.content) {
          if (b.type === 'tool_use') toolCallsById.set(b.id, b);
        }
      }
    }
    return (
      pruning.targets.length > 0 &&
      pruning.targets.every((target) => {
        const message = historyById.get(target.messageId);
        const result = message?.content.find(
          (b) => b.type === 'tool_result' && b.toolUseId === target.toolCallId,
        );
        const call = toolCallsById.get(target.toolCallId);
        return (
          !!message &&
          !!message.id &&
          !protectedIds.has(message.id) &&
          completedIds.has(message.id) &&
          !!result &&
          result.type === 'tool_result' &&
          !result.isError &&
          !result.errorCode &&
          !!call &&
          call.source === 'builtin' &&
          PRUNABLE_TOOLS.includes(call.name) &&
          builtInTools.has(call.name) &&
          typeof target.description === 'string' &&
          Array.from(target.description).length <= 1000 &&
          digest({ call, result }) === target.sourceDigest
        );
      })
    );
  } catch {
    return false;
  }
}
