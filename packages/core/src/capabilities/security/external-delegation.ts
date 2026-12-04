import type { Capability } from '../tools/index.js';

/**
 * 外部代理派发判定：只有同时声明 `agent:spawn` 与 `external:call` 的外部 harness 委派工具，
 * 才要求逐次人工确认；普通 MCP 工具仅声明 `external:call`，仍走常规权限裁决。
 * 该谓词保持包内私有，不通过 `index.ts` 导出，避免扩充 Core 公共 API。
 */
export function isExternalDelegation(capabilities: readonly Capability[]): boolean {
  return capabilities.includes('agent:spawn') && capabilities.includes('external:call');
}
