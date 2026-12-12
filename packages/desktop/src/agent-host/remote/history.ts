import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CanonicalMessage, SessionMetadata } from '@kiturone/kapibala';
import { sanitizeDisplayText } from '@kiturone/kapibala-host/internal';
import {
  REMOTE_LIMITS,
  type RemoteMessage,
  type RemoteTool,
} from '@kiturone/kapibala-protocol/remote';
import type { Workspaces } from '../workspaces.js';

/** 历史游标里签名的载荷；字段名与协议无关，只在主机侧解释。 */
interface CursorPayload {
  readonly version: 1;
  readonly workspaceId: string;
  readonly conversationId: string;
  /** 历史代际：分支切换、重试或历史替换都会改变它，旧游标随之失效。 */
  readonly epoch: string;
  /** 分页锚点：这是下一页的右开边界（此下标之前的消息属于更早的历史）。 */
  readonly index: number;
  /** 到期时刻；到期后即使签名有效也拒绝。 */
  readonly expiresAt: number;
}

/** 一次落盘历史的完整读取结果。 */
export interface LoadedHistory {
  readonly conversationId: string;
  readonly title: string;
  readonly epoch: string;
  readonly messages: readonly CanonicalMessage[];
}

/** 一页远程历史：消息按从早到晚排列，`nextCursor` 指向更早的一页。 */
export interface HistoryPage {
  readonly messages: RemoteMessage[];
  readonly nextCursor?: string;
  /** 是否因为字节或条数预算丢掉了更早的消息。 */
  readonly truncated: boolean;
}

/**
 * 远程历史读取与游标签发。
 * 前置约束：只读取落盘的规范历史，不打开托管会话、不占用运行锁；读取后立即释放句柄与写锁。
 * 失败边界：会话不存在、历史代际变化或游标签名不符都抛固定错误码，由业务层转成协议错误。
 * 设计取舍：游标里只放锚点下标与代际，用进程内随机密钥签名，主机不保存分页会话状态——
 *   浏览历史因此不占额度，也不会因为多个访问端翻页而堆积无人释放的读取上下文。
 *   进程重启后密钥更换，旧游标一律失效，这与「换代后旧结果不可确认」的语义一致。
 */
export class RemoteHistory {
  private secret?: { key: Buffer; expiresAt: number };

  constructor(private readonly workspaces: Workspaces) {}

  /** 读取一份完整落盘历史；会话不可读时抛 SESSION_NOT_FOUND。 */
  async load(workspaceId: string, conversationId: string): Promise<LoadedHistory> {
    const manager = this.workspaces.manager(workspaceId);
    try {
      const handle = await manager.open(conversationId, { autoUpgradeLegacy: false });
      try {
        const metadata: SessionMetadata | undefined = handle.metadata;
        const messages = await handle.store.load();
        return {
          conversationId: handle.conversationId,
          title: metadata?.customTitle ?? metadata?.title ?? '',
          epoch: historyEpoch(metadata),
          messages,
        };
      } finally {
        await handle.release();
      }
    } catch {
      throw new Error('SESSION_NOT_FOUND');
    } finally {
      await manager.close().catch(() => {});
    }
  }

  /** 会话标题的远程投影：脱敏并裁剪到协议上限。 */
  title(raw: string, redact: (text: string) => string): string {
    return sanitizeDisplayText(redact(raw), 200) || '未命名对话';
  }

  /** 首屏：最近 40 条、512 KiB 以内，并给出续读游标。 */
  head(workspaceId: string, loaded: LoadedHistory, redact: (text: string) => string): HistoryPage {
    const projected = projectCanonical(loaded.messages, redact);
    return this.slice(workspaceId, loaded, projected, projected.length);
  }

  /** 按游标取一页更早的历史；缺省游标等价于首屏。 */
  page(
    workspaceId: string,
    loaded: LoadedHistory,
    redact: (text: string) => string,
    cursor: string,
  ): HistoryPage {
    const projected = projectCanonical(loaded.messages, redact);
    return this.slice(
      workspaceId,
      loaded,
      projected,
      this.verify(cursor, workspaceId, loaded).index,
    );
  }

  /** 从右开边界向前取一页。 */
  private slice(
    workspaceId: string,
    loaded: LoadedHistory,
    projected: readonly RemoteMessage[],
    endExclusive: number,
  ): HistoryPage {
    const end = Math.min(endExclusive, projected.length);
    const messages: RemoteMessage[] = [];
    let bytes = 0;
    let start = end;
    for (let index = end - 1; index >= 0; index--) {
      const message = projected[index]!;
      const size = Buffer.byteLength(JSON.stringify(message), 'utf8');
      if (
        messages.length >= REMOTE_LIMITS.pageMessages ||
        (messages.length > 0 && bytes + size > REMOTE_LIMITS.pageBytes)
      )
        break;
      messages.push(message);
      bytes += size;
      start = index;
    }
    messages.reverse();
    return {
      messages,
      ...(start > 0 ? { nextCursor: this.sign(workspaceId, loaded, start) } : {}),
      truncated: start > 0,
    };
  }

  /** 签发游标：绑定工作区、会话、历史代际与锚点，限时有效。 */
  private sign(workspaceId: string, loaded: LoadedHistory, index: number): string {
    const payload: CursorPayload = {
      version: 1,
      workspaceId,
      conversationId: loaded.conversationId,
      epoch: loaded.epoch,
      index,
      expiresAt: Date.now() + REMOTE_LIMITS.cursorTtlMs,
    };
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    return `${body}.${this.signature(body).toString('base64url')}`;
  }

  /** 校验游标；签名、代际、作用域或有效期任一不符都抛 HISTORY_STALE。 */
  private verify(cursor: string, workspaceId: string, loaded: LoadedHistory): CursorPayload {
    const [body, signature] = cursor.split('.');
    if (!body || !signature) throw new Error('HISTORY_STALE');
    let payload: CursorPayload;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as CursorPayload;
    } catch {
      throw new Error('HISTORY_STALE');
    }
    if (payload.version !== 1 || !Number.isInteger(payload.index)) throw new Error('HISTORY_STALE');
    const expected = this.signature(body);
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw new Error('HISTORY_STALE');
    if (payload.expiresAt < Date.now()) throw new Error('HISTORY_STALE');
    if (
      payload.workspaceId !== workspaceId ||
      payload.conversationId !== loaded.conversationId ||
      payload.epoch !== loaded.epoch
    )
      throw new Error('HISTORY_STALE');
    if (payload.index < 0 || payload.index > loaded.messages.length)
      throw new Error('HISTORY_STALE');
    return payload;
  }

  /** 游标签名用的进程内密钥；到期后自动更换，旧游标随之失效。 */
  private signature(body: string): Buffer {
    if (!this.secret || this.secret.expiresAt < Date.now()) {
      this.secret = {
        key: randomBytes(32),
        expiresAt: Date.now() + 10 * REMOTE_LIMITS.cursorTtlMs,
      };
    }
    return createHmac('sha256', this.secret.key).update(body).digest();
  }
}

/** 历史代际：内容修订优先，其次物理修订；都缺失时退回到消息条数与活动时间。 */
function historyEpoch(metadata: SessionMetadata | undefined): string {
  if (!metadata) return 'unknown';
  return (
    metadata.contentRevision ??
    metadata.logRevision ??
    metadata.revision ??
    `${metadata.messageCount}:${metadata.lastActivityAt}`
  );
}

/** 单条消息正文上限；超出时按 UTF-8 边界截断并标记。 */
const MESSAGE_BYTES = REMOTE_LIMITS.messageBodyBytes;

/**
 * 把规范历史投影成远程展示消息。
 * 前置约束：输入是宿主侧已脱敏前的原文，`redact` 必须是当前工作区的凭证脱敏器。
 * 设计取舍：工具结果与工具调用合并成同一块的可读摘要，不把原始入参对象带出去；
 *   远端需要的是「它做了什么」，而不是可以重放的工具参数。
 */
export function projectCanonical(
  messages: readonly CanonicalMessage[],
  redact: (text: string) => string,
): RemoteMessage[] {
  const toolResults = new Map<string, { text: string; isError: boolean }>();
  for (const message of messages) {
    if (message.role !== 'tool') continue;
    for (const block of message.content) {
      if (block.type !== 'tool_result') continue;
      toolResults.set(block.toolUseId, {
        text: clampText(redact(block.content), MESSAGE_BYTES),
        isError: block.isError === true,
      });
    }
  }
  const projected: RemoteMessage[] = [];
  messages.forEach((message, index) => {
    if (message.role === 'tool') return;
    const blocks: RemoteMessage['blocks'] = [];
    let blockIndex = 0;
    for (const block of message.content) {
      const id = `${message.id ?? `m${index}`}:${blockIndex++}`;
      if (block.type === 'text') {
        const text = clampText(redact(block.text), MESSAGE_BYTES);
        if (!text.trim()) continue;
        blocks.push({
          id,
          kind: 'text',
          text,
          state: 'completed',
          revision: 0,
          ...(block.skillSource ? { skillName: clamp(block.skillSource.name) } : {}),
        });
        continue;
      }
      if (block.type === 'thinking') {
        const text = clampText(redact(block.thinking), MESSAGE_BYTES);
        if (!text.trim()) continue;
        blocks.push({ id, kind: 'thinking', text, state: 'completed', revision: 0 });
        continue;
      }
      if (block.type !== 'tool_use') continue;
      const result = toolResults.get(block.id);
      const tool: RemoteTool = {
        callId: block.id,
        name: clamp(block.name),
        displayName: clamp(block.name),
        invocation: clamp(
          sanitizeDisplayText(redact(summarizeToolInput(block.input, redact)), 200) ?? '',
        ),
        input: clampText(redact(JSON.stringify(block.input ?? {})), MESSAGE_BYTES),
        status: result ? (result.isError ? 'failed' : 'succeeded') : 'interrupted',
        ...(result ? { result: result.text } : {}),
      };
      blocks.push({ id, kind: 'tool', text: '', state: 'completed', revision: 0, tool });
    }
    if (blocks.length === 0) return;
    projected.push({
      id: message.id ?? `m${index}`,
      role: message.role,
      state: 'completed',
      persisted: true,
      blocks,
    });
  });
  return projected;
}

/** 工具调用的单行展示摘要；只取最常见的定位字段，取不到就退回空串。 */
function summarizeToolInput(
  input: Record<string, unknown> | undefined,
  redact: (text: string) => string,
): string {
  if (!input || typeof input !== 'object') return '';
  const candidate =
    input.path ?? input.filePath ?? input.command ?? input.CommandLine ?? input.url ?? input.query;
  return typeof candidate === 'string' ? redact(candidate) : '';
}

/** 按 UTF-8 边界截断到字节上限；不切断多字节字符，超出时附带截断标记。 */
export function clampText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buffer = Buffer.from(text, 'utf8');
  let end = maxBytes;
  // 只回退落在字符内部的续字节（10xxxxxx）；若边界正好落在字符起点，直接按位截断即可。
  // 多退一个字节会让最后一个字符残缺，解码出替换符，历史里就会出现「半个汉字」。
  while (end > 0 && (buffer[end]! & 0b1100_0000) === 0b1000_0000) end--;
  return `${buffer.subarray(0, end).toString('utf8')}\n…（内容过长，已截断）`;
}

function clamp(text: string): string {
  return text.length > 256 ? text.slice(0, 256) : text;
}
