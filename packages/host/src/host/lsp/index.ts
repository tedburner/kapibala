/**
 * @fileoverview LSP 子系统出口：注册表、诊断服务与写后钩子。
 */

export { languageServerDigest, listLanguageServers, resolveLanguageServer } from './registry.js';
export type { LanguageServer } from './registry.js';
export { LspService } from './service.js';
export type { LspServiceOptions } from './service.js';
export { attachPostEditDiagnostics } from './hook.js';
export type { LspDiagnostic, LspDiagnosticsResult, LspServerStatus, LspSnapshot } from './types.js';
