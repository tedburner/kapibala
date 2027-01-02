/**
 * @fileoverview DesktopHost 的 v0.1.19 扩展服务：托管 Boards 调度器、LSP 实时诊断视图与 SQLite 闭环记忆索引。
 *
 * 设计取舍：独立封装 v0.1.19 宿主状态与调度逻辑，避免 `desktop-host.ts` 膨胀。
 */

import fs from 'node:fs';
import { type PlanPermissionMode, resolveSessionProject } from '@kiturone/kapibala';
import {
  BoardScheduler,
  type BoardSessionDispatcher,
  BoardsStore,
  type HostObservabilityHub,
  type IndexedSearchHit,
  LspDiagnosticsStore,
  SqliteMemoryIndex,
  type SqliteMemoryIndexStats,
  type WorkspaceDiagnosticsView,
} from '@kiturone/kapibala-host/host';

/** `DesktopV0119Service` 构造选项。 */
export interface DesktopV0119ServiceOptions {
  readonly homeDirectory: string;
  readonly observability: HostObservabilityHub;
  readonly boardDispatcher?: BoardSessionDispatcher;
  readonly onBoardChange?: (root: string, scheduler: BoardScheduler) => void;
  readonly dispatcherForRoot?: (root: string) => BoardSessionDispatcher;
}

/** 桌面 AgentHost 的 v0.1.19 综合服务（Boards / LSP 诊断 / SQLite 记忆索引 / Plan 权限轴）。 */
export class DesktopV0119Service {
  private readonly homeDirectory: string;
  private readonly observability: HostObservabilityHub;
  private readonly boardDispatcher?: BoardSessionDispatcher;
  private readonly boardSchedulers = new Map<string, BoardScheduler>();
  private readonly memoryIndexes = new Map<string, SqliteMemoryIndex>();

  constructor(private readonly options: DesktopV0119ServiceOptions) {
    this.homeDirectory = options.homeDirectory;
    this.observability = options.observability;
    this.boardDispatcher = options.boardDispatcher;
  }

  /** 按项目物理根获取或创建共享 `BoardScheduler` 实例。 */
  getBoardScheduler(workspaceRoot: string): BoardScheduler {
    const physical = fs.realpathSync.native(workspaceRoot);
    const project = resolveSessionProject(physical, 'exact');
    const existing = this.boardSchedulers.get(project.projectKey);
    if (existing) return existing;
    const store = new BoardsStore({
      homeDirectory: this.homeDirectory,
      projectKey: project.projectKey,
    });
    const scheduler: BoardScheduler = new BoardScheduler({
      onChange: () => this.options.onBoardChange?.(physical, scheduler),
      store,
      dispatcher: this.options.dispatcherForRoot?.(physical) ?? this.boardDispatcher,
      eventLogger: this.observability.forDomain('host.boards'),
    });
    this.boardSchedulers.set(project.projectKey, scheduler);
    if (scheduler.listBoards().some((v) => v.board.autoClaim))
      queueMicrotask(() => this.options.onBoardChange?.(physical, scheduler));
    return scheduler;
  }

  /** 读取指定工作树或项目根的实时 LSP 诊断聚合视图。 */
  getLspDiagnostics(executionRoot: string): WorkspaceDiagnosticsView {
    return LspDiagnosticsStore.forRoot(executionRoot).snapshot();
  }

  /** 按项目物理根获取或创建派生 SQLite + FTS5 记忆索引实例。 */
  getMemoryIndex(workspaceRoot: string): SqliteMemoryIndex {
    const physical = fs.realpathSync.native(workspaceRoot);
    const project = resolveSessionProject(physical, 'exact');
    const existing = this.memoryIndexes.get(project.projectKey);
    if (existing) return existing;
    const index = new SqliteMemoryIndex({
      homeDirectory: this.homeDirectory,
      workspaceRoot: physical,
      eventLogger: this.observability.forDomain('host.memory.index'),
    });
    this.memoryIndexes.set(project.projectKey, index);
    return index;
  }

  /** 查询派生记忆索引统计（同步最新增量）。 */
  getMemoryIndexStats(workspaceRoot: string): SqliteMemoryIndexStats {
    return this.getMemoryIndex(workspaceRoot).sync();
  }

  /** 重建指定项目的派生 SQLite 记忆索引。 */
  rebuildMemoryIndex(workspaceRoot: string): SqliteMemoryIndexStats {
    return this.getMemoryIndex(workspaceRoot).rebuild();
  }

  /** 对指定项目的历史会话与 `MEMORY.md` 执行 FTS5 BM25 检索。 */
  searchMemoryIndex(workspaceRoot: string, query: string, limit = 15): IndexedSearchHit[] {
    const index = this.getMemoryIndex(workspaceRoot);

    return index.search(query, limit);
  }

  /** 释放已打开的 SQLite 连接句柄。 */
  close(): void {
    for (const index of this.memoryIndexes.values()) {
      index.close();
    }
    this.memoryIndexes.clear();
    this.boardSchedulers.clear();
  }

  /** 切换原生会话的正交 Plan 权限轴。 */
  async setSessionPermissionMode(
    target: { setPermissionMode(mode: PlanPermissionMode): void },
    mode: PlanPermissionMode,
  ): Promise<{ permissionMode: PlanPermissionMode }> {
    await target.setPermissionMode(mode);
    return { permissionMode: mode };
  }
}
