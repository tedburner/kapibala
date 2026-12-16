import type { PresentationEvent } from '@kiturone/kapibala-host/view-model';
import { REMOTE_LIMITS } from '@kiturone/kapibala-protocol/remote';
import type {
  RemoteMessage,
  RemoteOperation,
  RemoteRunReceipt,
} from '@kiturone/kapibala-protocol/remote';
import type { z } from 'zod';
import type { RunReceipt } from '../../shared/contracts.js';
import { clampText, remoteText } from './display-text.js';
import { fitMessage } from './message-budget.js';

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
    ...(receipt.error ? { error: receipt.error.code } : {}),
  };
}

/** 宿主展示消息 → 远程消息；只挑白名单字段，产物路径与附件字节不出本机。 */
export function toRemoteMessage(
  message: ViewMessageLike,
  redact: (s: string) => string = (s) => s,
): RemoteMessage {
  return fitMessage({
    id: message.id,
    role: message.role,
    state: message.state,
    persisted: message.persisted,
    blocks: mapBlocks(message.blocks, redact),
    ...(message.turnMeta?.modelLabel
      ? { turnMeta: { modelLabel: remoteText(redact(message.turnMeta.modelLabel)).slice(0, 256) } }
      : {}),
    ...(message.usage
      ? {
          usage: {
            promptTokens: message.usage.promptTokens,
            completionTokens: message.usage.completionTokens,
            totalTokens: message.usage.totalTokens,
          },
        }
      : {}),
  });
}

/** 展示块 → 远程块；工具产物、附件字节与路径全部丢弃，只保留用户判断所需的文本。 */
function mapBlocks(
  blocks: readonly ViewBlockLike[],
  redact: (s: string) => string,
): RemoteMessage['blocks'] {
  const cap = REMOTE_LIMITS.messageBodyBytes;
  return blocks.map((block) => ({
    id: block.id,
    kind: block.kind,
    text:
      block.tool || block.image || block.skillName
        ? ''
        : clampText(remoteText(redact(block.text)), cap),
    state: block.state,
    revision: block.revision,
    ...(block.skillName ? { skillName: remoteText(block.skillName) } : {}),
    ...(block.tool
      ? {
          tool: {
            callId: block.tool.callId,
            name: clampText(remoteText(redact(block.tool.name)), 256),
            // chip 由路径、命令等入参生成，只投影名称与动作，不转发目标摘要。
            displayName: clampText(
              remoteText(redact(block.tool.displayName || block.tool.name)),
              256,
            ),
            ...(block.tool.verb
              ? { verb: clampText(remoteText(redact(block.tool.verb)), 64) }
              : {}),
            invocation: '',
            input: '',
            status: block.tool.status,
            ...(block.tool.durationMs !== undefined ? { durationMs: block.tool.durationMs } : {}),
            ...(block.tool.elapsedMs !== undefined ? { elapsedMs: block.tool.elapsedMs } : {}),
          },
        }
      : {}),
    ...(block.image
      ? {
          image: {
            blobSha256: block.image.blobSha256,
            mediaType: block.image.mediaType,
            byteLength: block.image.byteLength,
          },
        }
      : {}),
  }));
}

/** 增量只保留归约器需要的身份与变更。未支持的本地事件不发送，历史替换由订阅层失效处理。 */
export function projectEvent(
  event: PresentationEvent,
  redact: (s: string) => string,
  options?: { readonly sequence?: number; readonly appendText?: string },
): Record<string, unknown> | undefined {
  const { conversationId, branchId, viewEpoch, operationId, change: c } = event;
  const sequence = options?.sequence ?? event.sequence;
  const base = {
    conversationId,
    branchId,
    viewEpoch,
    sequence,
    ...(operationId ? { operationId } : {}),
  };
  const type = c.type;
  switch (type) {
    case 'operation_started':
    case 'cancellation_requested':
      return { ...base, change: { type } };
    case 'operation_result':
    case 'operation_settled':
      return { ...base, change: { type, result: c.result } };
    case 'append':
      return {
        ...base,
        change: {
          type,
          messageId: c.messageId,
          blockId: c.blockId,
          kind: c.kind,
          text: options?.appendText ?? remoteText(redact(c.text)),
        },
      };
    case 'block_stopped':
      return { ...base, change: { type, blockId: c.blockId } };
    case 'stream_reset':
      return { ...base, change: { type, messageId: c.messageId } };
    case 'tool_changed':
      return {
        ...base,
        change: { type, messageId: c.messageId, block: mapBlocks([c.block], redact)[0] },
      };
    case 'message_committed':
      return {
        ...base,
        change: {
          type,
          message: toRemoteMessage(c.message, redact),
          provisionalId: c.provisionalId,
          ...(c.aliases ? { aliases: c.aliases } : {}),
        },
      };
    default:
      return undefined;
  }
}
