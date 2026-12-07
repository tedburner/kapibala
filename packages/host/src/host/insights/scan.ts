/**
 * @fileoverview 会话 JSONL 增量扫描：抽取计费 usage、工具调用结果与子代理身份。
 *
 * 约束：
 * - 只消费以换行结尾的完整记录，尾部半行留给下一次扫描；
 * - 找不到 header 时以文件名作为会话身份，绝不为缺失字段伪造 token；
 * - 单价缺失的模型只累计 token，不把费用伪装为 0。
 */

import fs from 'node:fs';
import type { ModelPricing } from '@kiturone/kapibala';

/** 扫描器内部错误；损坏记录由调用方决定跳过或重建。 */
export class SessionScanError extends Error {}

/** 单条 usage 的归因结果；`costMicrosByCurrency` 仅在配置单价时非空。 */
export interface SessionScanUsage {
  attemptId: string;
  modelId: string;
  timestamp: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costMicrosByCurrency: Record<string, number>;
}

/** 单次工具调用结果；成功以 `!isError` 判定。 */
export interface SessionToolCall {
  toolCallId: string;
  name: string;
  timestamp: number;
  success: boolean;
}

/** 与水位一起存储；保留文件头身份与跨扫描边界的未闭合工具事务。 */
export interface SessionScanState {
  sessionId: string;
  subagent: boolean;
  firstTimestamp: number;
  pendingCalls: Array<[id: string, call: { name: string; timestamp: number }]>;
}

/** 一次增量扫描产物；`consumedBytes` 是相对本次起始偏移的新增完整字节数。 */
export interface SessionScanResult {
  state: SessionScanState;
  usages: SessionScanUsage[];
  toolCalls: SessionToolCall[];
  consumedBytes: number;
}

/** 数字字段安全读取；非法或负数视为 0，不据此计费。 */
const num = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

/** 按单价换算微单位费用；缓存读取价缺省回退输入价。 */
function costMicros(
  pricing: ModelPricing | undefined,
  promptTokens: number,
  cachedTokens: number,
  completionTokens: number,
): Record<string, number> {
  if (!pricing) return {};
  const cached = Math.min(cachedTokens, promptTokens);
  const uncached = promptTokens - cached;
  const micros = Math.round(
    uncached * pricing.inputPerMillion +
      cached * (pricing.cacheReadPerMillion ?? pricing.inputPerMillion) +
      completionTokens * pricing.outputPerMillion,
  );
  return micros > 0 ? { [pricing.currency]: micros } : {};
}

/**
 * 从 `offset` 开始扫描会话文件；读取失败或结构不可解析时抛出 `SessionScanError`。
 *
 * @param file 会话 JSONL 绝对路径
 * @param offset 已消费字节位置
 * @param fileKey 文件名（用于缺失 header 时的会话身份）
 * @param resolvePricing 模型单价回查
 * @param previous 与起始偏移对应的文件头及未闭合工具事务；从头扫描时不传
 */
export function scanSessionFile(
  file: string,
  offset: number,
  fileKey: string,
  resolvePricing?: (modelId: string) => ModelPricing | undefined,
  previous?: SessionScanState,
): SessionScanResult | undefined {
  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch (error) {
    throw new SessionScanError(`Cannot read session file: ${(error as Error).name}`);
  }
  // 索引读取文件大小后若文件被截短，等下次结算从头扫描，避免提交错误的水位。
  if (offset > buffer.byteLength) return undefined;
  const chunk = buffer.subarray(offset);
  const lastNewline = chunk.lastIndexOf(0x0a);
  if (lastNewline < 0) return undefined;
  const text = chunk.subarray(0, lastNewline + 1).toString('utf8');
  const usages: SessionScanUsage[] = [];
  const toolCalls: SessionToolCall[] = [];
  const pendingCalls = new Map(previous?.pendingCalls);
  let sessionId = previous?.sessionId;
  let subagent = previous?.subagent ?? false;
  let firstTimestamp = previous?.firstTimestamp ?? 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let record: { type?: unknown; timestamp?: unknown; payload?: unknown };
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const payload =
      record.payload && typeof record.payload === 'object'
        ? (record.payload as Record<string, unknown>)
        : {};
    const timestamp =
      typeof record.timestamp === 'number' && record.timestamp > 0 ? record.timestamp : 0;
    if (!firstTimestamp && timestamp) firstTimestamp = timestamp;
    switch (record.type) {
      case 'header': {
        if (typeof payload.conversationId === 'string') sessionId = payload.conversationId;
        if (payload.delegation && typeof payload.delegation === 'object') subagent = true;
        break;
      }
      case 'usage': {
        const attemptId = typeof payload.attemptId === 'string' ? payload.attemptId : undefined;
        const modelId = typeof payload.modelId === 'string' ? payload.modelId : undefined;
        const usage =
          payload.usage && typeof payload.usage === 'object'
            ? (payload.usage as Record<string, unknown>)
            : undefined;
        if (!attemptId || !modelId || !usage) break;
        const promptTokens = num(usage.promptTokens);
        const completionTokens = num(usage.completionTokens);
        const cachedTokens = num(usage.cachedPromptTokens);
        // 会话账本已记录的成本随历史保留；旧记录或摘要没有账单时才按现价估算。
        const { costMicros: recordedCost, currency } = payload;
        const hasRecordedCost =
          typeof recordedCost === 'number' &&
          Number.isSafeInteger(recordedCost) &&
          recordedCost >= 0 &&
          (currency === 'CNY' || currency === 'USD');
        usages.push({
          attemptId,
          modelId,
          timestamp: timestamp || Date.now(),
          promptTokens,
          completionTokens,
          cachedTokens,
          costMicrosByCurrency: hasRecordedCost
            ? { [currency]: recordedCost }
            : costMicros(resolvePricing?.(modelId), promptTokens, cachedTokens, completionTokens),
        });
        break;
      }
      case 'message': {
        const role = payload.role;
        const content = Array.isArray(payload.content) ? payload.content : [];
        // 工具结果只与上一条 assistant 的连续事务配对；中断后进入新轮次即丢弃旧意图。
        if (role !== 'tool') pendingCalls.clear();
        if (role === 'assistant') {
          for (const block of content) {
            if (
              block &&
              typeof block === 'object' &&
              (block as { type?: unknown }).type === 'tool_use' &&
              typeof (block as { id?: unknown }).id === 'string' &&
              typeof (block as { name?: unknown }).name === 'string'
            ) {
              pendingCalls.set((block as { id: string }).id, {
                name: (block as { name: string }).name,
                timestamp: timestamp || Date.now(),
              });
            }
          }
        } else if (role === 'tool') {
          for (const block of content) {
            if (
              !block ||
              typeof block !== 'object' ||
              (block as { type?: unknown }).type !== 'tool_result' ||
              typeof (block as { toolUseId?: unknown }).toolUseId !== 'string'
            )
              continue;
            const id = (block as { toolUseId: string }).toolUseId;
            const call = pendingCalls.get(id);
            if (!call) continue;
            pendingCalls.delete(id);
            toolCalls.push({
              toolCallId: id,
              name: call.name,
              timestamp: timestamp || call.timestamp,
              success: (block as { isError?: unknown }).isError !== true,
            });
          }
        }
        break;
      }
      default:
        break;
    }
  }
  return {
    state: {
      sessionId: sessionId ?? fileKey.replace(/\.jsonl$/u, ''),
      subagent,
      firstTimestamp,
      pendingCalls: [...pendingCalls],
    },
    usages,
    toolCalls,
    consumedBytes: lastNewline + 1,
  };
}
