import { KapibalaError } from '../errors/index.js';
import type { CanonicalMessage } from '../types/index.js';
import type { SessionRecord, SessionRecordType } from './session-store.js';

/**
 * 会话记录类型到归属类别的唯一真源：新增 `SessionRecordType` 成员时 TypeScript 编译器
 * 强制要求在此登记 `'global'` 或 `'branch'`，同步驱动运行时合法类型集合与全局控制记录判定。
 */
export const SESSION_RECORD_KIND = {
  header: 'global',
  message: 'branch',
  run_started: 'branch',
  run_finished: 'branch',
  message_state: 'branch',
  history_repair: 'branch',
  usage: 'global',
  checkpoint: 'branch',
  context_pruned: 'branch',
  compaction_state: 'branch',
  title: 'global',
  reset: 'branch',
  legacy_import: 'global',
  branch_created: 'global',
  branch_selected: 'global',
  branch_summary: 'branch',
  archive_state: 'global',
  pin_state: 'global',
  plan_state: 'branch',
  mode_state: 'global',
  watch_state: 'global',
  worktree_binding: 'global',
} as const satisfies Record<SessionRecordType, 'global' | 'branch'>;

/**
 * 判断指定记录类型是否属于全局控制记录。
 *
 * 约束与保证：
 * - 全局控制记录的 `parentId` 为 `null`，不推进分支上下文叶子；
 * - 其余记录为分支记录，必须有合法的前驱因果 `parentId` 并推进对应分支的叶子。
 */
export function isGlobalControlRecordType(type: SessionRecordType): boolean {
  return SESSION_RECORD_KIND[type] === 'global';
}

/**
 * 沿 `parentId` 从目标记录回溯至根节点，返回按根到目标正序排列的因果链。
 *
 * 失败边界：内置 `visited` 防环守卫；遇到缺失前驱或异常环路时立即终止回溯，不会陷入死循环。
 */
export function collectCausalChain(
  recordMap: ReadonlyMap<string, SessionRecord>,
  targetRecordId: string,
): SessionRecord[] {
  const causalChain: SessionRecord[] = [];
  const visited = new Set<string>();
  let curr: string | null = targetRecordId;
  while (curr) {
    if (visited.has(curr)) break;
    visited.add(curr);
    const rec = recordMap.get(curr);
    if (!rec) break;
    causalChain.push(rec);
    curr = rec.parentId;
  }
  causalChain.reverse();
  return causalChain;
}

/**
 * 校验目标切点是否处于完整闭合的工具事务边界。
 *
 * 保证与约束：
 * - 沿目标切点因果链从根至切点按因果顺序扫描；
 * - 若因果链中包含发起了 `tool_use` 的 `assistant` 消息，必须紧随其后且在切点之前包含全部对应的 `tool_result` 结果（或对应 `history_repair` 闭合记录）；
 * - 若切点为非 `header` 的全局控制记录，抛出 `INVALID_FORK_POINT`；
 * - 若切点位于未闭合工具事务的内部（包括发起 `tool_use` 的 `assistant` 自身，或仅回填了部分工具结果的 `tool` 消息），
 *   抛出 `UNCLOSED_TOOL_TRANSACTION_FORK` 错误拒绝分叉，绝不依赖推测修复。
 */
export function assertClosedToolTransaction(
  records: readonly SessionRecord[],
  targetRecordId: string,
): void {
  const recordMap = new Map<string, SessionRecord>(records.map((r) => [r.recordId, r]));
  const targetRecord = recordMap.get(targetRecordId);
  if (!targetRecord) {
    throw new Error(`Target record not found: ${targetRecordId}`);
  }

  // 严格拦截全局控制记录（title/usage 等非 header 控制记录）作为分支切点（N3）
  if (targetRecord.type !== 'header' && isGlobalControlRecordType(targetRecord.type)) {
    throw new KapibalaError(
      `Cannot fork or branch from a global control record: ${targetRecord.type}`,
      {
        code: 'INVALID_FORK_POINT',
        safeMessage: '无法在全局控制记录处创建分支或派生会话',
      },
    );
  }

  const causalChain = collectCausalChain(recordMap, targetRecordId);
  const pendingToolCalls = new Set<string>();

  for (const rec of causalChain) {
    // 识别崩溃恢复的 history_repair 记录并闭合悬挂工具调用（N2）
    if (rec.type === 'history_repair') {
      const payload = rec.payload as unknown as { toolCallId?: string };
      if (payload && typeof payload.toolCallId === 'string') {
        pendingToolCalls.delete(payload.toolCallId);
      }
      continue;
    }

    if (rec.type === 'message') {
      const payload = rec.payload as unknown as CanonicalMessage;
      if (payload.role === 'assistant') {
        if (pendingToolCalls.size > 0) {
          throw new KapibalaError('Cannot fork or branch from an unclosed tool transaction', {
            code: 'UNCLOSED_TOOL_TRANSACTION_FORK',
            safeMessage: '无法在未闭合工具事务处创建分支或派生会话',
          });
        }
        if (Array.isArray(payload.content)) {
          for (const block of payload.content) {
            if (block.type === 'tool_use' && typeof block.id === 'string') {
              pendingToolCalls.add(block.id);
            }
          }
        }
      } else if (payload.role === 'tool') {
        if (Array.isArray(payload.content)) {
          for (const block of payload.content) {
            if (block.type === 'tool_result' && typeof block.toolUseId === 'string') {
              pendingToolCalls.delete(block.toolUseId);
            }
          }
        }
        const legacyToolCallId = (payload as unknown as { tool_call_id?: unknown }).tool_call_id;
        if (typeof legacyToolCallId === 'string') {
          pendingToolCalls.delete(legacyToolCallId);
        }
      } else if (payload.role === 'user') {
        if (pendingToolCalls.size > 0) {
          throw new KapibalaError('Cannot fork or branch from an unclosed tool transaction', {
            code: 'UNCLOSED_TOOL_TRANSACTION_FORK',
            safeMessage: '无法在未闭合工具事务处创建分支或派生会话',
          });
        }
      }
    }
  }

  if (pendingToolCalls.size > 0) {
    throw new KapibalaError('Cannot fork or branch from an unclosed tool transaction', {
      code: 'UNCLOSED_TOOL_TRANSACTION_FORK',
      safeMessage: '无法在未闭合工具事务处创建分支或派生会话',
    });
  }
}
