import { REMOTE_LIMITS } from '@kiturone/kapibala-protocol/remote';
import type {
  RemoteMessage,
  RemoteOperation,
  RemoteRunReceipt,
} from '@kiturone/kapibala-protocol/remote';
import type { z } from 'zod';
import type { RunReceipt } from '../../shared/contracts.js';
import { clampText } from './history.js';

/** 快照里的运行事实；直接沿用协议 schema 的推断类型，避免两处字段漂移。 */
export type RemoteOperationView = z.infer<typeof RemoteOperation>;

/** 宿主展示消息的最小形状；只取远程投影需要的字段，不依赖宿主包的具体类型。 */
export interface ViewMessageLike {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'system' | 'tool';
  readonly state: 'streaming' | 'completed' | 'interrupted';
  readonly persisted: boolean;
  readonly blocks: readonly ViewBlockLike[];
  readonly usage?: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  };
  readonly turnMeta?: {
    readonly agentName?: string;
    readonly modelLabel?: string;
    readonly effortLabel?: string;
    readonly modeLabel?: string;
  };
}

/** 宿主展示块的最小形状；工具与图片的扩展字段在这里显式收窄。 */
export interface ViewBlockLike {
  readonly id: string;
  readonly kind: 'text' | 'thinking' | 'tool' | 'image';
  readonly text: string;
  readonly state: 'streaming' | 'completed' | 'interrupted';
  readonly revision: number;
  readonly skillName?: string;
  readonly tool?: {
    readonly callId: string;
    readonly name: string;
    readonly displayName: string;
    readonly invocation: string;
    readonly verb?: string;
    readonly chip?: string;
    readonly mono?: boolean;
    readonly input: string;
    readonly status: 'running' | 'succeeded' | 'failed' | 'interrupted';
    readonly result?: string;
    readonly durationMs?: number;
    readonly elapsedMs?: number;
  };
  readonly image?: {
    readonly blobSha256: string;
    readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
    readonly byteLength: number;
    readonly width?: number;
    readonly height?: number;
    readonly name?: string;
  };
}

/** 宿主运行收据 → 远程收据；缺失的开始时间按 0 表达「未知」，不伪造时刻。 */
export function toRemoteReceipt(receipt: RunReceipt): RemoteRunReceipt {
  return {
    workspaceId: receipt.workspaceId,
    sessionId: receipt.sessionId,
    runId: receipt.runId,
    operationId: receipt.operationId,
    phase: receipt.phase,
    startedAt: receipt.startedAt ?? 0,
    ...(receipt.settledAt !== undefined ? { settledAt: receipt.settledAt } : {}),
    ...(receipt.result ? { result: receipt.result } : {}),
    ...(receipt.error ? { error: clampText(receipt.error.message, 512) } : {}),
  };
}

/** 宿主展示消息 → 远程消息；只挑白名单字段，产物路径与附件字节不出本机。 */
export function toRemoteMessage(message: ViewMessageLike): RemoteMessage {
  return {
    id: message.id,
    role: message.role,
    state: message.state,
    persisted: message.persisted,
    blocks: mapBlocks(message.blocks),
    ...(message.usage
      ? {
          usage: {
            promptTokens: message.usage.promptTokens,
            completionTokens: message.usage.completionTokens,
            totalTokens: message.usage.totalTokens,
          },
        }
      : {}),
    ...(message.turnMeta
      ? {
          turnMeta: {
            ...(message.turnMeta.agentName ? { agentName: message.turnMeta.agentName } : {}),
            ...(message.turnMeta.modelLabel ? { modelLabel: message.turnMeta.modelLabel } : {}),
            ...(message.turnMeta.effortLabel ? { effortLabel: message.turnMeta.effortLabel } : {}),
            ...(message.turnMeta.modeLabel ? { modeLabel: message.turnMeta.modeLabel } : {}),
          },
        }
      : {}),
  };
}

/** 展示块 → 远程块；工具产物、附件字节与路径全部丢弃，只保留用户判断所需的文本。 */
function mapBlocks(blocks: readonly ViewBlockLike[]): RemoteMessage['blocks'] {
  const cap = REMOTE_LIMITS.messageBodyBytes;
  return blocks.map((block) => ({
    id: block.id,
    kind: block.kind,
    text: clampText(block.text, cap),
    state: block.state,
    revision: block.revision,
    ...(block.skillName ? { skillName: block.skillName } : {}),
    ...(block.tool
      ? {
          tool: {
            callId: block.tool.callId,
            name: clampText(block.tool.name, 256),
            displayName: clampText(block.tool.displayName, 256),
            invocation: clampText(block.tool.invocation, 64 * 1024),
            ...(block.tool.verb ? { verb: block.tool.verb } : {}),
            ...(block.tool.chip ? { chip: clampText(block.tool.chip, 512) } : {}),
            ...(block.tool.mono !== undefined ? { mono: block.tool.mono } : {}),
            input: clampText(block.tool.input, 64 * 1024),
            status: block.tool.status,
            ...(block.tool.result !== undefined
              ? { result: clampText(block.tool.result, 64 * 1024) }
              : {}),
            ...(block.tool.durationMs !== undefined ? { durationMs: block.tool.durationMs } : {}),
            ...(block.tool.elapsedMs !== undefined ? { elapsedMs: block.tool.elapsedMs } : {}),
          },
        }
      : {}),
    ...(block.image ? { image: { ...block.image } } : {}),
  }));
}
