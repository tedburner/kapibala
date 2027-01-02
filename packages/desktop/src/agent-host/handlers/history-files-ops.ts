import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  CrossProjectSessionCatalog,
  PathSandbox,
  SessionLock,
  type SessionManager,
  SessionReferenceReader,
  isSamePath,
  toNativePhysicalPath,
} from '@kiturone/kapibala';
import { type BlobStore, redactText } from '@kiturone/kapibala-host/host';
import { sanitizeDisplayText } from '@kiturone/kapibala-host/internal';
import { LIMITS, type Output } from '../../shared/contracts.js';
import type { DesktopHost } from '../desktop-host.js';
import { enumerateWorkspaceFiles, readWorkspaceFile } from '../workspace-files.js';
import {
  cleanupOrphanedWorktreeAfterSessionDelete,
  resolveClosedConversationTarget,
  resolveVerifiedExecutionRoot,
} from './worktree-checkpoint-ops.js';

/** 历史页只投影白名单字段并统一脱敏；归档页与活跃页共用同一投影，避免两处字段漂移。 */
export function projectHistory(
  host: DesktopHost,
  list: Awaited<ReturnType<SessionManager['list']>>,
  redact: (text: string) => string,
): Output<'session.list'> {
  return {
    ...list,
    items: list.items.map((item) => ({
      conversationId: item.conversationId,
      title: redact(item.title),
      messageCount: item.messageCount,
      lastActivityAt: item.lastActivityAt,
      pinned: item.pinned === true,
      unavailableReason: item.unavailableReason,
      ...(item.delegation
        ? {
            delegation: {
              parentSessionId: item.delegation.parentSessionId,
              ...(item.delegation.parentTitle
                ? { parentTitle: redact(item.delegation.parentTitle) }
                : {}),
              taskName: redact(item.delegation.taskName),
            },
          }
        : {}),
    })),
  };
}
/**
 * 只读读取单条归档（或历史）会话的消息与工具调用摘要：
 * - 全程不修改 `archive_state`，读取完毕立即在 `finally` 释放句柄与管理器，绝不残留写锁；
 * - 将同一轮内的连续助手步骤（`tool_use` + `tool_result` + 回复正文）折叠为单条助手记录并脱敏裁剪至安全帧预算内。
 */
export async function readArchivedConversation(
  host: DesktopHost,
  workspaceId: string,
  conversationId: string,
): Promise<Output<'session.readArchived'>> {
  host.workspaces.get(workspaceId, true);
  const redact = host.settings.captureRedactor(workspaceId);
  const manager = host.workspaces.manager(workspaceId);
  try {
    const openedHandle = await manager.open(conversationId, { autoUpgradeLegacy: false });
    try {
      const meta = openedHandle.metadata;
      const canonical = await openedHandle.store.load();
      const toolErrors = new Map<string, boolean>();
      for (const msg of canonical) {
        if (msg.role !== 'tool') continue;
        for (const block of msg.content) {
          if (block.type === 'tool_result') {
            toolErrors.set(block.toolUseId, Boolean(block.isError));
          }
        }
      }

      type PreviewTurn = Output<'session.readArchived'>['items'][number];
      const merged: Array<{
        id: string;
        role: 'user' | 'assistant';
        timestamp: number;
        texts: string[];
        tools: Array<{ name: string; summary: string; isError?: boolean }>;
      }> = [];

      const summarizeToolInput = (rawInput: unknown): string => {
        if (rawInput && typeof rawInput === 'object') {
          const obj = rawInput as Record<string, unknown>;
          const candidate =
            obj.path ??
            obj.filePath ??
            obj.command ??
            obj.CommandLine ??
            obj.url ??
            obj.query ??
            obj.pattern ??
            obj.description;
          if (typeof candidate === 'string' && candidate.trim()) {
            return sanitizeDisplayText(redact(candidate.trim()), 120) ?? '';
          }
        }
        return '';
      };

      for (const msg of canonical) {
        if (msg.role === 'user') {
          const userTexts: string[] = [];
          for (const block of msg.content) {
            if (block.type === 'text' && block.text.trim()) {
              userTexts.push(redact(block.text.trim()));
            }
          }
          if (userTexts.length > 0) {
            merged.push({
              id: msg.id ?? randomUUID(),
              role: 'user',
              timestamp: msg.timestamp ?? meta?.lastActivityAt ?? 0,
              texts: userTexts,
              tools: [],
            });
          }
        } else if (msg.role === 'assistant') {
          const assistantTexts: string[] = [];
          const stepTools: Array<{ name: string; summary: string; isError?: boolean }> = [];
          for (const block of msg.content) {
            if (block.type === 'text' && block.text.trim()) {
              assistantTexts.push(redact(block.text.trim()));
            } else if (block.type === 'tool_use') {
              stepTools.push({
                name: redact(block.name),
                summary: summarizeToolInput(block.input),
                isError: toolErrors.get(block.id) ?? false,
              });
            }
          }
          if (assistantTexts.length === 0 && stepTools.length === 0) continue;
          const prev = merged.at(-1);
          if (prev && prev.role === 'assistant') {
            prev.texts.push(...assistantTexts);
            prev.tools.push(...stepTools);
            if (msg.timestamp && msg.timestamp > prev.timestamp) {
              prev.timestamp = msg.timestamp;
            }
          } else {
            merged.push({
              id: msg.id ?? randomUUID(),
              role: 'assistant',
              timestamp: msg.timestamp ?? meta?.lastActivityAt ?? 0,
              texts: assistantTexts,
              tools: stepTools,
            });
          }
        }
      }

      let truncated = merged.length > 200;
      const tailSlice = truncated ? merged.slice(-200) : merged;
      let remainingBytes = 512 * 1024;
      const items: PreviewTurn[] = [];

      for (let i = tailSlice.length - 1; i >= 0; i -= 1) {
        const entry = tailSlice[i]!;
        let joinedText = entry.texts.join('\n\n');
        if (joinedText.length > 16_000) {
          joinedText = `${joinedText.slice(0, 16_000)}\n…`;
          truncated = true;
        }
        const byteLen = Buffer.byteLength(joinedText, 'utf8') + 256;
        if (byteLen > remainingBytes && items.length > 0) {
          truncated = true;
          break;
        }
        remainingBytes = Math.max(0, remainingBytes - byteLen);
        items.push({
          id: entry.id,
          role: entry.role,
          timestamp: Math.max(0, Math.trunc(entry.timestamp)),
          text: joinedText,
          toolSummaries: entry.tools.slice(0, 64),
        });
      }
      items.reverse();

      const rawTitle = meta?.customTitle ?? meta?.title ?? '';
      return {
        conversationId: openedHandle.conversationId,
        title: sanitizeDisplayText(redact(rawTitle), 200) || '未命名对话',
        archived: meta?.archived ?? true,
        ...(meta?.gitBranch ? { gitBranch: sanitizeDisplayText(redact(meta.gitBranch), 120) } : {}),
        lastActivityAt: Math.max(0, Math.trunc(meta?.lastActivityAt ?? 0)),
        messageCount: Math.max(0, Math.trunc(meta?.messageCount ?? canonical.length)),
        truncated,
        items,
      };
    } finally {
      await openedHandle.release();
    }
  } finally {
    await manager.close();
  }
}

/**
 * 归档/恢复/删除都以「会话文件不被本进程持有」为前提。
 *
 * - 运行中的会话直接拒绝（SESSION_IN_USE）：归档或删除会中断用户任务，不静默代做；
 * - 仅持有空闲句柄时先关闭再交给 SessionManager，否则同进程内的写锁会让操作以 SESSION_LOCKED 失败；
 * - 会话身份只在对应空间的桶内解析，跨空间同名 ID 不会命中别处历史。
 */
export async function mutateSession(
  host: DesktopHost,
  workspaceId: string,
  conversationId: string,
  method: 'session.archive' | 'session.restore' | 'session.delete',
): Promise<void> {
  const slot = host.kernel.findSlot(workspaceId, conversationId);
  let deletedWorktreeId = method === 'session.delete' ? slot?.handle.worktree()?.id : undefined;
  if (slot) {
    if (slot.closing) throw new Error('SESSION_BUSY');
    if (slot.run && slot.run.phase !== 'idle') throw new Error('SESSION_IN_USE');
    await host.kernel.close(slot);
  }
  if (method === 'session.archive' || method === 'session.delete') {
    await host.terminals.closeBySession(`native:${workspaceId}:${conversationId}`);
  }
  const manager = host.workspaces.manager(workspaceId);
  try {
    if (method === 'session.archive') await manager.archiveSession(conversationId);
    else if (method === 'session.restore') await manager.restoreSession(conversationId);
    else {
      if (!deletedWorktreeId) {
        const matched = await manager
          .list(1, {
            pageSize: 1,
            includeArchived: true,
            filter: (item) => item.conversationId === conversationId,
          })
          .catch(() => undefined);
        deletedWorktreeId = matched?.items[0]?.worktree?.id;
      }
      await manager.deleteSession(conversationId);
      for (const openSlot of host.kernel.allSlots()) {
        if (openSlot.scope.workspaceId === workspaceId) {
          openSlot.handle.forgetDelegation(conversationId);
        }
      }
    }
  } finally {
    await manager.close();
  }
  if (method === 'session.delete' && deletedWorktreeId) {
    await cleanupOrphanedWorktreeAfterSessionDelete(host, workspaceId, deletedWorktreeId);
  }
}
/**
 * 重命名已打开或未打开的会话。
 *
 * - 句柄在本进程时走打开的 Store：不必抢写锁，运行中也能改名而不打断任务；
 * - 未打开时交给 SessionManager 自己取锁、追加 title 记录并释放；
 * - 两条路径都只写控制记录，不搬动文件、不改正文历史。
 */
export async function renameConversation(
  host: DesktopHost,
  workspaceId: string,
  conversationId: string,
  title: string,
): Promise<void> {
  const slot = host.kernel.findSlot(workspaceId, conversationId);
  if (slot) {
    if (slot.closing) throw new Error('SESSION_BUSY');
    await slot.handle.rename(title);
    return;
  }
  const manager = host.workspaces.manager(workspaceId);
  try {
    await manager.renameSession(conversationId, title);
  } finally {
    await manager.close();
  }
}
/** 置顶只改列表次序；与重命名同样优先复用已打开的句柄，不要求先停止任务。 */
export async function pinConversation(
  host: DesktopHost,
  workspaceId: string,
  conversationId: string,
  pinned: boolean,
): Promise<void> {
  const slot = host.kernel.findSlot(workspaceId, conversationId);
  if (slot) {
    if (slot.closing) throw new Error('SESSION_BUSY');
    await slot.handle.setPinned(pinned);
    return;
  }
  const manager = host.workspaces.manager(workspaceId);
  try {
    await manager.pinSession(conversationId, pinned);
  } finally {
    await manager.close();
  }
}
/**
 * 工作区或受管 Git Worktree 文件路径枚举（相对路径清单），供 composer `@` 文件补全与右侧工作台 `Files` 树使用。
 * 当传入 `worktreeId` 时强制核验该工作树归属当前工作区且通过四步 `.git` 双向回链校验。
 */
export function listFiles(
  host: DesktopHost,
  workspaceId: string,
  query?: string,
  worktreeId?: string,
): Output<'workspace.listFiles'> {
  const root = resolveVerifiedExecutionRoot(host, workspaceId, worktreeId);
  return enumerateWorkspaceFiles(root, {
    maxFiles: 5000,
    maxDepth: 16,
    ...(query !== undefined ? { query } : {}),
  });
}

/**
 * 只读读取工作区或已验真受管工作树内的单个文件（硬禁区拒绝 `.kapibala` 与敏感 `.env*`，512 KiB UTF-8 截断并脱敏）。
 */
export function readFile(
  host: DesktopHost,
  workspaceId: string,
  targetPath: string,
  worktreeId?: string,
): Output<'workspace.readFile'> {
  const root = resolveVerifiedExecutionRoot(host, workspaceId, worktreeId);
  const redact = host.settings.captureRedactor(workspaceId);
  const read = readWorkspaceFile({ root, targetPath });
  return {
    ...read,
    content: read.binary ? '' : redact(read.content),
  };
}

/**
 * 带 8 条上限与 15s TTL 的 `BlobStore.readDataUrl` LRU 读取包装，
 * 防止多片连续拉取同一张大图时反复触盘并重复 Base64 编码。
 */
export async function readCachedBlobDataUrl(
  host: DesktopHost,
  blobSha256: string,
  mediaType: Parameters<BlobStore['readDataUrl']>[1],
): Promise<string | null> {
  const key = `${blobSha256}:${mediaType}`;
  const now = Date.now();
  const cached = host.blobDataUrlCache.get(key);
  if (cached) {
    if (cached.expiresAt > now) {
      host.blobDataUrlCache.delete(key);
      host.blobDataUrlCache.set(key, cached);
      return cached.dataUrl;
    }
    host.blobDataUrlCache.delete(key);
  }
  const dataUrl = await host.blobStore.readDataUrl(blobSha256, mediaType);
  if (!dataUrl) return null;
  for (const [entryKey, entryVal] of host.blobDataUrlCache) {
    if (entryVal.expiresAt <= now) {
      host.blobDataUrlCache.delete(entryKey);
    }
  }
  while (host.blobDataUrlCache.size >= host.blobDataUrlCacheMax) {
    const oldest = host.blobDataUrlCache.keys().next().value;
    if (oldest === undefined) break;
    host.blobDataUrlCache.delete(oldest);
  }
  host.blobDataUrlCache.set(key, {
    dataUrl,
    expiresAt: now + host.blobDataUrlCacheTtlMs,
  });
  return dataUrl;
}
