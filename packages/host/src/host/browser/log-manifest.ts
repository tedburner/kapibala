/**
 * @fileoverview 内嵌 CDP 浏览器子系统与工具的 `HOST_SUBSYSTEM_LOG_MANIFEST` 片段（控制 `observability.ts` ≤ 600 行）。
 */

/** 内嵌 CDP 浏览器 6 个受控工具的可观测性登记项。 */
export const HOST_BROWSER_TOOL_LOG_MANIFEST = {
  browser_snapshot: {
    kind: 'tool',
    domain: 'host.browser',
    auditEvents: ['browser.action_executed'],
    description: '内嵌 CDP 浏览器只读状态快照',
  },
  browser_console: {
    kind: 'tool',
    domain: 'host.browser',
    auditEvents: ['browser.action_executed'],
    description: '内嵌 CDP 浏览器脱敏控制台读取',
  },
  browser_network: {
    kind: 'tool',
    domain: 'host.browser',
    auditEvents: ['browser.action_executed'],
    description: '内嵌 CDP 浏览器脱敏网络请求读取',
  },
  browser_screenshot: {
    kind: 'tool',
    domain: 'host.browser',
    auditEvents: ['browser.action_executed'],
    description: '内嵌 CDP 浏览器可视区截图',
  },
  browser_navigate: {
    kind: 'tool',
    domain: 'host.browser',
    auditEvents: ['browser.navigation_blocked', 'browser.action_executed'],
    description: '内嵌 CDP 浏览器受控回环导航',
  },
  browser_interact: {
    kind: 'tool',
    domain: 'host.browser',
    auditEvents: ['browser.action_executed'],
    description: '内嵌 CDP 浏览器受控页面交互',
  },
} as const;
