/**
 * @fileoverview LSP 子系统的共享类型。
 *
 * 边界：诊断只保留严重度、行列与截断后的消息；不携带源码片段、文档 URI 或服务器 stderr。
 */

/** 压缩后的单条诊断；行列从 1 开始，消息最长 240 字符。 */
export interface LspDiagnostic {
  severity: 'error' | 'warning' | 'information' | 'hint';
  line: number;
  character: number;
  message: string;
}

/** 单个语言服务器的运行状态。 */
export interface LspServerStatus {
  languageId: string;
  command: string;
  digest: string;
  available: boolean;
  approved: boolean;
  /** 连续失败次数；达到 3 次熔断，本次进程不再自动诊断。 */
  consecutiveFailures: number;
  disabled: boolean;
  /** 最近一次失败的安全原因（不含路径与 stderr）。 */
  lastFailure?: string;
}

/** `lsp/status` 聚合快照。 */
export interface LspSnapshot {
  projectRootDigest: string;
  servers: LspServerStatus[];
  enabled: boolean;
}

/** 诊断被跳过或失败的原因；失败类原因必须显式回注“未完成”，不得伪装为无错误。 */
export type LspSkippedReason =
  | 'disabled'
  | 'unsupported'
  | 'unavailable'
  | 'not-approved'
  | 'outside-project'
  | 'circuit-open'
  | 'timeout'
  | 'server-exited'
  | 'protocol-limit'
  | 'binary-missing'
  | 'server-error';

/** 诊断请求结果；`skipped` 说明为何未产生诊断。 */
export interface LspDiagnosticsResult {
  semanticText?: string;
  fileDigest?: string;
  languageId?: string;
  skipped?: LspSkippedReason;
  diagnostics: LspDiagnostic[];
}
