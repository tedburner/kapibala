import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { type CanonicalMessage, SessionStore, normalizedProjectRoot } from '@kiturone/kapibala';
import { projectHistory } from '@kiturone/kapibala-host/host';
import { sanitizeDisplayText } from '@kiturone/kapibala-host/internal';
import { REMOTE_LIMITS, type RemoteMessage } from '@kiturone/kapibala-protocol/remote';
import { LIMITS } from '../../shared/contracts.js';
import type { Workspaces } from '../workspaces.js';
import { remoteText } from './display-text.js';
import { toRemoteMessage } from './projection.js';

/** 历史游标里签名的载荷；字段名与协议无关，只在主机侧解释。 */
interface CursorPayload {
  readonly version: 1;
  readonly workspaceId: string;
  readonly conversationId: string;
  /** 历史代际：分支切换、重试或历史替换都会改变它，旧游标随之失效。 */
  readonly epoch: string;
  /** 分页锚点：当前页最早一条消息的稳定展示 ID（下一页只取该消息之前的更早历史）。 */
  readonly beforeMessageId: string;
  /** 到期时刻；到期后即使签名有效也拒绝。 */
  readonly expiresAt: number;
}

/** 一次落盘历史的完整读取结果。 */
export interface LoadedHistory {
  readonly branchId?: string;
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
 * 前置约束：只读取落盘的规范历史，不申请运行锁、不修复原文件。
 * 失败边界：会话不存在、历史代际变化或游标签名不符都抛固定错误码，由业务层转成协议错误。
 * 设计取舍：游标里只放锚点下标与代际，用进程内随机密钥签名，主机不保存分页会话状态——
 *   浏览历史因此不占额度，也不会因为多个访问端翻页而堆积无人释放的读取上下文。
 *   进程重启后密钥更换，旧游标一律失效，这与「换代后旧结果不可确认」的语义一致。
 */
export class RemoteHistory {
  private secret = randomBytes(32);

  constructor(private readonly workspaces: Workspaces) {}

  /** 读取一份完整落盘历史；会话不可读时抛 SESSION_NOT_FOUND。 */
  async load(workspaceId: string, conversationId: string): Promise<LoadedHistory> {
    const manager = this.workspaces.manager(workspaceId);
    try {
      const list = await manager.list(1, {
        filter: (item) => item.conversationId === conversationId,
      });
      const metadata = list.items[0];
      if (
        !metadata ||
        !/^\d+_[a-zA-Z0-9-]+\.jsonl$/.test(metadata.fileName) ||
        !metadata.fileName.endsWith(`_${conversationId}.jsonl`)
      )
        throw new Error('SESSION_NOT_FOUND');
      const file = join(manager.directory, metadata.fileName);
      if (!lstatSync(file).isFile()) throw new Error('SESSION_NOT_FOUND');
      const store = await SessionStore.open(file, { maxReadBytes: LIMITS.history, readOnly: true });
      const { header } = await store.loadState();
      if (
        header.conversationId !== conversationId ||
        normalizedProjectRoot(header.projectRoot) !==
          normalizedProjectRoot(manager.project.projectRoot)
      )
        throw new Error('SESSION_NOT_FOUND');
      const messages = await store.load();
      // 只用改变既有历史的控制记录推进代际。普通消息追加及标题修改保留原锚点。
      const records = await store.readRecords();
      const boundary = records
        .reverse()
        .find((r) =>
          [
            'header',
            'reset',
            'branch_selected',
            'history_repair',
            'message_state',
            'branch_summary',
          ].includes(r.type),
        );
      const epoch = createHash('sha256')
        .update(JSON.stringify([store.getActiveBranchId(), boundary?.recordId]))
        .digest('base64url');
      return {
        conversationId,
        branchId: store.getActiveBranchId(),
        title: metadata.customTitle ?? metadata.title ?? '',
        epoch,
        messages,
      };
    } catch {
      throw new Error('SESSION_NOT_FOUND');
    } finally {
      await manager.close().catch(() => {});
    }
  }

  /** 会话标题的远程投影：脱敏并裁剪到协议上限。 */
  title(raw: string, redact: (text: string) => string): string {
    return sanitizeDisplayText(remoteText(redact(raw)), 200) || '未命名对话';
  }

  /** 首屏：最近 40 条、512 KiB 以内，并给出续读游标。 */
  head(
    workspaceId: string,
    loaded: LoadedHistory,
    redact: (text: string) => string,
    deviceKey = '',
    live?: RemoteMessage[],
  ): HistoryPage {
    const projected =
      live ??
      projectCanonical(
        loaded.messages,
        redact,
        JSON.stringify([loaded.conversationId, loaded.branchId ?? 'main']),
      );
    return this.slice(workspaceId, loaded, projected, projected.length, deviceKey);
  }

  /** 按游标取一页更早的历史；缺省游标等价于首屏。 */
  page(
    workspaceId: string,
    loaded: LoadedHistory,
    redact: (text: string) => string,
    cursor: string,
    deviceKey = '',
  ): HistoryPage {
    const projected = projectCanonical(
      loaded.messages,
      redact,
      JSON.stringify([loaded.conversationId, loaded.branchId ?? 'main']),
    );
    const payload = this.verify(cursor, workspaceId, loaded, deviceKey);
    const endExclusive = projected.findIndex((message) => message.id === payload.beforeMessageId);
    if (endExclusive < 0) throw new Error('HISTORY_STALE');
    return this.slice(workspaceId, loaded, projected, endExclusive, deviceKey);
  }

  /** 从右开边界向前取一页。 */
  private slice(
    workspaceId: string,
    loaded: LoadedHistory,
    projected: readonly RemoteMessage[],
    endExclusive: number,
    deviceKey: string,
  ): HistoryPage {
    const end = Math.min(endExclusive, projected.length);
    const messages: RemoteMessage[] = [];
    // 给游标、JSON 外壳和分隔符预留空间，首条同样不得突破预算。
    let bytes = 1024;
    let start = end;
    for (let index = end - 1; index >= 0; index--) {
      const message = projected[index]!;
      const size = Buffer.byteLength(JSON.stringify(message), 'utf8') + 1;
      if (size + 1024 > REMOTE_LIMITS.pageBytes) throw new Error('PAYLOAD_TOO_LARGE');
      if (messages.length >= REMOTE_LIMITS.pageMessages || bytes + size > REMOTE_LIMITS.pageBytes)
        break;
      messages.push(message);
      bytes += size;
      start = index;
    }
    messages.reverse();
    const anchor = messages[0]?.id;
    return {
      messages,
      ...(start > 0 && anchor
        ? { nextCursor: this.sign(workspaceId, loaded, anchor, deviceKey) }
        : {}),
      truncated: start > 0,
    };
  }

  /** 签发游标：绑定工作区、会话、历史代际与稳定消息锚点，限时有效。 */
  private sign(
    workspaceId: string,
    loaded: LoadedHistory,
    beforeMessageId: string,
    deviceKey: string,
  ): string {
    const payload: CursorPayload = {
      version: 1,
      workspaceId,
      conversationId: loaded.conversationId,
      epoch: loaded.epoch,
      beforeMessageId,
      expiresAt: Date.now() + REMOTE_LIMITS.cursorTtlMs,
    };
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    return `${body}.${this.signature(body, deviceKey).toString('base64url')}`;
  }

  /** 校验游标；签名、代际、作用域或有效期任一不符都抛 HISTORY_STALE。 */
  private verify(
    cursor: string,
    workspaceId: string,
    loaded: LoadedHistory,
    deviceKey: string,
  ): CursorPayload {
    const [body, signature, extra] = cursor.split('.');
    if (extra !== undefined) throw new Error('HISTORY_STALE');
    if (!body || !signature) throw new Error('HISTORY_STALE');
    let payload: CursorPayload;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as CursorPayload;
    } catch {
      throw new Error('HISTORY_STALE');
    }
    if (
      payload.version !== 1 ||
      typeof payload.beforeMessageId !== 'string' ||
      payload.beforeMessageId.length === 0
    )
      throw new Error('HISTORY_STALE');
    const expected = this.signature(body, deviceKey);
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw new Error('HISTORY_STALE');
    if (payload.expiresAt <= Date.now()) throw new Error('HISTORY_STALE');
    if (
      payload.workspaceId !== workspaceId ||
      payload.conversationId !== loaded.conversationId ||
      payload.epoch !== loaded.epoch
    )
      throw new Error('HISTORY_STALE');
    return payload;
  }

  /** 仅在服务换代时废弃整代游标。同一代内以各自的到期时间为准，重连仍能接着翻页。 */
  invalidateCursors(): void {
    this.secret.fill(0);
    this.secret = randomBytes(32);
  }

  private signature(body: string, deviceKey: string): Buffer {
    return createHmac('sha256', this.secret)
      .update(JSON.stringify([deviceKey, body]))
      .digest();
  }
}

/** 落盘与活跃会话沿用宿主相同的展示身份和工具配对算法，再经远程白名单移除私有字段。 */
export function projectCanonical(
  messages: readonly CanonicalMessage[],
  redact: (text: string) => string,
  scope = '',
): RemoteMessage[] {
  return projectHistory(messages, scope, redact).map((message) => toRemoteMessage(message));
}
