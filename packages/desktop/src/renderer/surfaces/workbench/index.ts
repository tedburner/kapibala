/**
 * Kapibala UI 2.0 右侧多标签工程工作台（`WorkbenchStage`）公共导出入口。
 * 采用显式命名重导出（禁用 `export *`），供应用壳顶层装配与测试模块按需消费。
 */
export {
  ContextTab,
  type ContextTabProps,
} from './context/ContextTab.js';
export type {
  DiffReviewFindingDisposition,
  DiffReviewFindingItem,
  DiffReviewFindingSeverity,
} from './DiffInlineCards.js';
export {
  type DiffScopeMode,
  DiffTab,
  type DiffTabProps,
  type DiffViewMode,
} from './DiffTab.js';
export {
  type ApplyWorktreeMergeResult,
  buildWorktreeConflictResolutionPrompt,
  DiffWorktreePanel,
  type DiffWorktreePanelProps,
  type RestoreCheckpointResult,
} from './DiffWorktreePanel.js';
export {
  buildSplitDiffRows,
  type DiffLineKind,
  type DiffStatusBadgeMeta,
  type ParsedDiffHunk,
  type ParsedDiffRow,
  parseUnifiedDiffPatch,
  resolveDiffStatusBadge,
  type SplitDiffPair,
} from './diff-parser.js';
export {
  EvidenceDashboard,
  type EvidenceDashboardProps,
} from './EvidenceDashboard.js';
export type {
  WorkspaceFileReadResult,
  WorkspaceFileSearchHandler,
  WorkspaceFileSearchResult,
} from './file-types.js';
export {
  type FileLineSelection,
  FileSourceView,
  type FileSourceViewProps,
} from './FileSourceView.js';
export {
  FilesWorkspace,
  type FilesWorkspaceInputs,
  type FilesWorkspaceProps,
} from './FilesWorkspace.js';
export {
  FilesTree,
  type FilesTreeProps,
} from './FilesTree.js';
export {
  InspectorTab,
  type InspectorTabProps,
} from './InspectorTab.js';
export {
  LspDiagnosticsPanel,
  type LspDiagnosticsPanelProps,
  type WorkbenchDiagnosticItem,
} from './LspDiagnosticsPanel.js';
export {
  formatPreviewBytes,
  PreviewTab,
  type PreviewTabProps,
} from './PreviewTab.js';
export {
  MAX_SESSION_TERMINALS,
  type TerminalInstanceState,
  type TerminalRendererMount,
  type TerminalShellOption,
  TerminalTab,
  type TerminalTabProps,
  type TerminalViewportRenderProps,
} from './TerminalTab.js';
export {
  WorkbenchStage,
  type WorkbenchStageProps,
} from './WorkbenchStage.js';
export {
  WorkbenchStartPage,
  type WorkbenchStartPageProps,
} from './WorkbenchStartPage.js';
export { XtermViewport } from './XtermViewport.js';
export {
  clearTerminalReplayTail,
  emitTerminalStreamData,
  focusTerminalSafely,
  getTerminalReplayTail,
  resolveXtermThemeFromTokens,
  setTerminalReplayTail,
  subscribeTerminalStreamData,
} from './xterm-theme.js';
