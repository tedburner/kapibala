/**
 * @fileoverview 面向桌面工作台的 LSP 实时诊断聚合与订阅流（按 `executionRoot` 隔离）。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { LspDiagnostic } from './types.js';

/** 单个文件的实时诊断条目快照。 */
export interface FileDiagnosticsEntry {
  readonly relativePath: string;
  readonly updatedAt: number;
  readonly version: number;
  readonly diagnostics: readonly LspDiagnostic[];
}

/** 面向桌面工作台投影的诊断聚合视图。 */
export interface WorkspaceDiagnosticsView {
  readonly executionRoot: string;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly files: readonly FileDiagnosticsEntry[];
}

type Listener = (view: WorkspaceDiagnosticsView) => void;

/** 按 `executionRoot` 隔离的实时诊断存储；最多保留 200 个活跃文件，超出淘汰最旧项。 */
export class LspDiagnosticsStore {
  private static readonly stores = new Map<string, LspDiagnosticsStore>();
  private readonly executionRoot: string;
  private readonly entries = new Map<string, FileDiagnosticsEntry>();
  private readonly listeners = new Set<Listener>();
  private revision = 0;

  constructor(executionRoot: string) {
    this.executionRoot = fs.realpathSync.native(executionRoot);
  }

  /** 按工作树物理根复用同一诊断存储，让写后钩子、主动 `lsp_query` 与桌面工作台共享实时视图。 */
  static forRoot(executionRoot: string): LspDiagnosticsStore {
    const physical = fs.realpathSync.native(executionRoot);
    const existing = LspDiagnosticsStore.stores.get(physical);
    if (existing) return existing;
    const created = new LspDiagnosticsStore(physical);
    LspDiagnosticsStore.stores.set(physical, created);
    return created;
  }

  /** 更新单个文件的诊断结果；若新版本不高于旧版本则跳过，避免乱序覆盖。 */
  updateFile(relativePath: string, diagnostics: readonly LspDiagnostic[], version?: number): void {
    const normalized = relativePath.split(path.sep).join('/');
    const nextVersion = version ?? ++this.revision;
    const prev = this.entries.get(normalized);
    if (prev && nextVersion < prev.version) return;
    if (diagnostics.length === 0) {
      this.entries.delete(normalized);
    } else {
      if (!this.entries.has(normalized) && this.entries.size >= 200) {
        const oldest = this.entries.keys().next().value;
        if (oldest) this.entries.delete(oldest);
      }
      this.entries.set(normalized, {
        relativePath: normalized,
        updatedAt: Date.now(),
        version: nextVersion,
        diagnostics: [...diagnostics],
      });
    }
    this.emit();
  }

  /** 读取当前工作区聚合诊断视图（按错误数降序、路径升序稳定排列）。 */
  snapshot(): WorkspaceDiagnosticsView {
    let errorCount = 0;
    let warningCount = 0;
    const files = [...this.entries.values()].sort((a, b) => {
      const aErr = a.diagnostics.filter((d) => d.severity === 'error').length;
      const bErr = b.diagnostics.filter((d) => d.severity === 'error').length;
      return bErr - aErr || a.relativePath.localeCompare(b.relativePath);
    });
    for (const file of files) {
      for (const diag of file.diagnostics) {
        if (diag.severity === 'error') errorCount++;
        else if (diag.severity === 'warning') warningCount++;
      }
    }
    return {
      executionRoot: this.executionRoot,
      errorCount,
      warningCount,
      files,
    };
  }

  /** 订阅诊断视图变更；返回退订函数。 */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 生成用于“一键发送诊断报错给 Agent 修复”的脱敏紧凑上下文。 */
  formatForAgentPrompt(maxItems = 25): string {
    const view = this.snapshot();
    const lines: string[] = [
      `LSP 诊断摘要（错误 ${view.errorCount}，警告 ${view.warningCount}）：`,
    ];
    let emitted = 0;
    for (const file of view.files) {
      for (const d of file.diagnostics) {
        if (emitted >= maxItems) break;
        lines.push(`- ${file.relativePath}:${d.line}:${d.character} (${d.severity}) ${d.message}`);
        emitted++;
      }
      if (emitted >= maxItems) break;
    }
    return lines.join('\n');
  }

  private emit(): void {
    const view = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(view);
      } catch {
        /* 订阅方异常不影响其它监听者。 */
      }
    }
  }
}
