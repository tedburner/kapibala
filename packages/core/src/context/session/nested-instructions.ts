import fs from 'node:fs';
import path from 'node:path';
import {
  PROJECT_INSTRUCTION_FILENAMES,
  discoverNestedInstructions,
  formatNestedInstructionsBlock,
  normalizeInstructionPathKey,
} from '../../capabilities/instructions/index.js';
import { extractFileWriteTargetPaths } from '../../capabilities/security/escape-paths.js';
import type { Tool } from '../../capabilities/tools/index.js';
import { type EventLogger, digestLogPath } from '../../extensibility/logging/index.js';
import type { CanonicalMessage, ToolResultBlock } from '../../types/index.js';
import { isPathInside } from '../workspace.js';

/** 投影历史中已生效的动态子目录指令快照。 */
export interface DynamicInstructionSyncResult {
  readonly coveredDirs: Set<string>;
  readonly activeBytes: number;
}

/**
 * 会话内子目录指令（`AGENTS.md` / `CLAUDE.md` 等）按需发现、路径规范化与投影缓存追踪器。
 *
 * 设计取舍与约束：
 * - 懒缓存 `realpathSync.native` 后的指令根与启动覆盖目录，避免每次工具返回重复做磁盘解析；
 * - 按 `(historyLength, lastMessageId, projectionGeneration)` 三元组缓存投影扫描结果，
 *   确保同一批次多工具调用不重复触发 `project(history)`，同时在 L1 剪枝或 L2 压缩后自动失效重算；
 * - 仅信任宿主写入的结构化 `nestedInstructions` 元数据，绝不从普通工具输出文本中反向解析标记，
 *   防止仓库文档内容伪造标记跳过真实子目录指令。
 */
export class NestedInstructionTracker {
  private readonly dynamicInstructionPaths = new Map<string, string>();
  private canonicalInstructionBase?: {
    readonly root: string;
    readonly coveredDirs: ReadonlySet<string>;
  };
  private dynamicInstructionCache?: {
    readonly historyLength: number;
    readonly lastMessageId?: string;
    readonly projectionGeneration: number;
    readonly coveredDirs: ReadonlySet<string>;
    readonly activeBytes: number;
  };

  /** 使投影扫描缓存失效；用于历史变更、回滚或分支切换后强制下一次重新同步。 */
  invalidateCache(): void {
    this.dynamicInstructionCache = undefined;
  }

  /** 清空已追踪的动态子目录路径与投影缓存；用于会话清空或重置。 */
  reset(): void {
    this.dynamicInstructionPaths.clear();
    this.dynamicInstructionCache = undefined;
  }

  /** 返回当前缓存的动态子目录指令物理路径迭代视图（调用方需先执行同步以确保最新）。 */
  getDynamicPaths(): IterableIterator<string> {
    return this.dynamicInstructionPaths.values();
  }

  /** 懒计算并缓存规范化指令根与启动覆盖目录，避免每次工具结果重复做 `realpathSync`。 */
  private getCanonicalInstructionBase(
    instructionProjectRoot: string,
    cwd: string,
  ): {
    readonly root: string;
    readonly coveredDirs: ReadonlySet<string>;
  } {
    if (this.canonicalInstructionBase) return this.canonicalInstructionBase;
    const root = fs.realpathSync.native(instructionProjectRoot);
    const resolvedCwd = fs.realpathSync.native(cwd);
    const coveredDirs = new Set<string>([normalizeInstructionPathKey(root)]);
    const relCwd = path.relative(root, resolvedCwd);
    if (relCwd && !relCwd.startsWith('..') && !path.isAbsolute(relCwd)) {
      let dir = root;
      for (const seg of relCwd.split(path.sep).filter(Boolean)) {
        dir = path.join(dir, seg);
        try {
          coveredDirs.add(normalizeInstructionPathKey(fs.realpathSync.native(dir)));
        } catch {
          coveredDirs.add(normalizeInstructionPathKey(dir));
        }
      }
    }
    this.canonicalInstructionBase = { root, coveredDirs };
    return this.canonicalInstructionBase;
  }

  /**
   * 从当前有效投影历史重建已注入的子目录指令集合，兼顾重开会话去重与压缩淘汰后按需重注。
   *
   * 失败边界：路径解析或文件系统异常时降级返回当前已收集集合（可能为空），绝不阻断会话主流程。
   */
  syncFromProjectedHistory(params: {
    readonly history: readonly CanonicalMessage[];
    readonly projectionGeneration: number;
    readonly projectHistory: () => readonly CanonicalMessage[];
    readonly instructionProjectRoot: string;
    readonly cwd: string;
  }): DynamicInstructionSyncResult {
    const historyLength = params.history.length;
    const lastMessageId = params.history.at(-1)?.id;
    const projectionGeneration = params.projectionGeneration;
    if (
      this.dynamicInstructionCache &&
      this.dynamicInstructionCache.historyLength === historyLength &&
      this.dynamicInstructionCache.lastMessageId === lastMessageId &&
      this.dynamicInstructionCache.projectionGeneration === projectionGeneration
    ) {
      return {
        coveredDirs: new Set(this.dynamicInstructionCache.coveredDirs),
        activeBytes: this.dynamicInstructionCache.activeBytes,
      };
    }

    const coveredDirs = new Set<string>();
    let activeBytes = 0;
    try {
      const base = this.getCanonicalInstructionBase(params.instructionProjectRoot, params.cwd);
      const root = base.root;
      for (const dirKey of base.coveredDirs) {
        coveredDirs.add(dirKey);
      }

      const validFilenames = new Set<string>(PROJECT_INSTRUCTION_FILENAMES);
      const activeNestedMap = new Map<string, string>();
      const countedPaths = new Set<string>();
      for (const msg of params.projectHistory()) {
        if (msg.role !== 'tool') continue;
        for (const block of msg.content) {
          if (block.type !== 'tool_result' || block.isError) continue;
          if (!block.nestedInstructions || block.nestedInstructions.length === 0) continue;
          for (const item of block.nestedInstructions) {
            const relPath = item.relativePath?.trim();
            if (!relPath || path.isAbsolute(relPath)) continue;
            const candidate = path.resolve(root, relPath);
            if (!isPathInside(root, candidate)) continue;
            let canonical = candidate;
            try {
              canonical = fs.realpathSync.native(candidate);
            } catch {
              /* 文件事后被删仍按工作区相对路径保留目录去重语义 */
            }
            if (!isPathInside(root, canonical)) continue;
            if (!validFilenames.has(path.basename(canonical))) continue;
            const dirKey = normalizeInstructionPathKey(path.dirname(canonical));
            const fileKey = normalizeInstructionPathKey(canonical);
            coveredDirs.add(dirKey);
            activeNestedMap.set(dirKey, canonical);
            if (!countedPaths.has(fileKey)) {
              countedPaths.add(fileKey);
              activeBytes += Math.max(0, item.bytes);
            }
          }
        }
      }
      this.dynamicInstructionPaths.clear();
      for (const [k, v] of activeNestedMap) {
        this.dynamicInstructionPaths.set(k, v);
      }
      this.dynamicInstructionCache = {
        historyLength,
        lastMessageId,
        projectionGeneration,
        coveredDirs: new Set(coveredDirs),
        activeBytes,
      };
    } catch {
      /* 路径异常时降级为空集合，不阻断主流程 */
    }
    return { coveredDirs, activeBytes };
  }

  /**
   * 在文件读写类工具成功返回后按需追加未覆盖子目录指令块，并写入结构化日志。
   *
   * 失败边界：属于最佳努力增强；工具出错、显式禁用项目指令或发生任何内部异常时均静默跳过，
   * 保证已成功的工具调用结果不受污染。
   */
  async appendForToolResult(params: {
    readonly tool: Tool;
    readonly input: Record<string, unknown>;
    readonly result: ToolResultBlock;
    readonly runId: string;
    readonly sessionId: string;
    readonly omitProjectInstructions: boolean;
    readonly startupTotalBytes: number;
    readonly instructionProjectRoot: string;
    readonly workspaceRoot: string;
    readonly cwd: string;
    readonly history: readonly CanonicalMessage[];
    readonly projectionGeneration: number;
    readonly projectHistory: () => readonly CanonicalMessage[];
    readonly eventLogger: EventLogger;
    readonly inFlightDirs: Set<string>;
    readonly inFlightBytes: { value: number };
  }): Promise<void> {
    const { tool, input, result, inFlightDirs, inFlightBytes } = params;
    if (result.isError) return;
    if (params.omitProjectInstructions) return;
    if (
      tool.name !== 'read_file' &&
      tool.name !== 'write_file' &&
      tool.name !== 'edit_file' &&
      tool.name !== 'multi_edit' &&
      tool.name !== 'apply_patch'
    ) {
      return;
    }
    try {
      const targetPaths =
        tool.name === 'read_file'
          ? typeof input.path === 'string' && input.path.trim()
            ? [input.path]
            : []
          : extractFileWriteTargetPaths(tool.name, input);
      if (targetPaths.length === 0) return;

      const { coveredDirs, activeBytes } = this.syncFromProjectedHistory({
        history: params.history,
        projectionGeneration: params.projectionGeneration,
        projectHistory: params.projectHistory,
        instructionProjectRoot: params.instructionProjectRoot,
        cwd: params.cwd,
      });
      for (const d of inFlightDirs) {
        coveredDirs.add(d);
      }
      const beforeDirs = new Set(coveredDirs);

      const baseBytes = params.startupTotalBytes + activeBytes + inFlightBytes.value;
      const isFullRead =
        tool.name === 'read_file' && input.startLine === undefined && input.endLine === undefined;
      const discovery = discoverNestedInstructions({
        projectRoot: params.instructionProjectRoot,
        workspaceRoot: params.workspaceRoot,
        targetPaths,
        ...(isFullRead ? { selfReadPaths: targetPaths } : {}),
        coveredDirectories: coveredDirs,
        currentTotalBytes: baseBytes,
      });
      // 仅记录本批尚未落盘的新发现目录，绝不把历史 coveredDirs 灌回 inFlightDirs，
      // 避免轮内触发 L1 剪枝或 L2 压缩后永久抑制已淘汰子目录指令的重新补注。
      for (const d of coveredDirs) {
        if (!beforeDirs.has(d)) inFlightDirs.add(d);
      }
      inFlightBytes.value += Math.max(0, discovery.nextTotalBytes - baseBytes);

      if (discovery.loaded.length > 0) {
        const blockText = formatNestedInstructionsBlock(discovery.loaded);
        result.content = result.content ? `${result.content}\n\n${blockText}` : blockText;
        result.nestedInstructions = discovery.loaded.map((item) => ({
          relativePath: item.relativePath,
          bytes: Buffer.byteLength(item.content, 'utf8'),
        }));
        for (const item of discovery.loaded) {
          this.dynamicInstructionPaths.set(
            normalizeInstructionPathKey(path.dirname(item.path)),
            item.path,
          );
          await params.eventLogger.record({
            level: 'info',
            domain: 'core.context',
            event: 'instructions.nested_loaded',
            sessionId: params.sessionId,
            runId: params.runId,
            fields: {
              byteLength: Buffer.byteLength(item.content, 'utf8'),
              pathDigest: digestLogPath(item.path),
              count: discovery.loaded.length,
            },
          });
        }
      }

      for (const skipped of discovery.skipped) {
        await params.eventLogger.record({
          level: 'warn',
          domain: 'core.context',
          event: 'instructions.nested_skipped',
          sessionId: params.sessionId,
          runId: params.runId,
          fields: {
            reason: skipped.reason,
            pathDigest: digestLogPath(skipped.path),
          },
        });
      }
    } catch {
      /* 子目录指令按需补充为最佳努力增强，任何异常绝不污染已成功的工具调用结果 */
    }
  }
}
