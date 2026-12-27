/**
 * @fileoverview 宿主层内嵌 CDP 浏览器受控 Agent 工具集（6 个工具：4 个只读观测 + 2 个需审批交互）。
 *
 * 设计约束：
 * - 只读观测工具（`browser_snapshot` / `browser_console` / `browser_network` / `browser_screenshot`）
 *   无写副作用，在 `Auto` / `Auto-Review` Layer 1 自动放行；
 * - 导航与交互工具（`browser_navigate` / `browser_interact`）标记 `dangerous: true` 强制需审批，
 *   且导航仅限显式端口的本机回环开发地址。
 */

import { type ImageBlock, type Tool, defineTool } from '@kiturone/kapibala';
import type { HostBrowserService } from './browser-bridge.js';

/** 构造由 `HostBrowserService` 驱动的 6 个受控内嵌浏览器工具。 */
export function createHostBrowserTools(
  service: HostBrowserService,
  sessionId?: string,
): readonly Tool[] {
  const sid = sessionId ?? 'host';

  const snapshot = defineTool<Record<string, unknown>, string>({
    name: 'browser_snapshot',
    description: '读取当前已打开内嵌 CDP 浏览器回环页面的 URL、标题与错误计数摘要（只读）。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    metadata: { source: 'builtin', permissions: ['fs:read'], readOnlyHint: true },
    execute: async () => JSON.stringify(await service.getState(sid), null, 2),
  });

  const consoleTool = defineTool<Record<string, unknown>, string>({
    name: 'browser_console',
    description: '读取内嵌 CDP 浏览器脱敏后的 Console 日志与未捕获异常（只读，最多 200 条）。',
    parameters: {
      type: 'object',
      properties: {
        onlyErrors: { type: 'boolean', description: '仅返回 error/warn 级别条目' },
      },
      additionalProperties: false,
    },
    metadata: { source: 'builtin', permissions: ['fs:read'], readOnlyHint: true },
    execute: async (input) => {
      const diag = await service.getDiagnostics(sid);
      const list = input.onlyErrors
        ? diag.console.filter((c) => c.level === 'error' || c.level === 'warn')
        : diag.console;
      return JSON.stringify(list.slice(-50), null, 2);
    },
  });

  const networkTool = defineTool<Record<string, unknown>, string>({
    name: 'browser_network',
    description: '读取内嵌 CDP 浏览器脱敏后的 Network 请求摘要与失败请求（只读，最多 200 条）。',
    parameters: {
      type: 'object',
      properties: {
        onlyFailed: { type: 'boolean', description: '仅返回失败或 4xx/5xx 请求' },
      },
      additionalProperties: false,
    },
    metadata: { source: 'builtin', permissions: ['fs:read'], readOnlyHint: true },
    execute: async (input) => {
      const diag = await service.getDiagnostics(sid);
      const list = input.onlyFailed ? diag.network.filter((n) => !n.ok) : diag.network;
      return JSON.stringify(list.slice(-50), null, 2);
    },
  });

  const screenshotTool = defineTool<
    Record<string, unknown>,
    { content: string; attachments: ImageBlock[] }
  >({
    name: 'browser_screenshot',
    description: '截取当前内嵌 CDP 浏览器可视区域 PNG 截图并返回尺寸与可用状态（只读）。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    metadata: { source: 'builtin', permissions: ['fs:read'], readOnlyHint: true },
    execute: async (_, ctx) => {
      const shot = await service.captureScreenshot(sid);
      if (!shot || !ctx.stageImageBlob || !shot.dataUrl.startsWith('data:image/png;base64,'))
        throw new Error('BROWSER_SCREENSHOT_UNAVAILABLE');
      const bytes = Buffer.from(shot.dataUrl.slice('data:image/png;base64,'.length), 'base64');
      const image = await ctx.stageImageBlob(bytes, { name: 'browser.png' });
      return {
        content: JSON.stringify({ width: shot.width, height: shot.height, captured: true }),
        attachments: [image],
      };
    },
    toExecutionResult: (raw) => ({
      ...raw,
      execution: { version: 1, dispatchOutcome: 'succeeded' },
    }),
  });

  const navigateTool = defineTool<Record<string, unknown>, string>({
    name: 'browser_navigate',
    description: '将内嵌 CDP 浏览器导航至显式端口的本机回环开发服务 URL（非回环地址一律硬拦截）。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '目标本机回环 URL，例如 http://localhost:5173' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    metadata: { source: 'builtin', permissions: ['net:outbound'], dangerous: true },
    execute: async (input) => {
      const url = typeof input.url === 'string' ? input.url : '';
      return JSON.stringify(await service.navigate(url, sid), null, 2);
    },
  });

  const interactTool = defineTool<Record<string, unknown>, string>({
    name: 'browser_interact',
    description: '在当前内嵌 CDP 浏览器回环页面上执行受控交互（click / fill / press）。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['click', 'fill', 'press'] },
        selector: { type: 'string', description: '目标元素 CSS 选择器' },
        value: { type: 'string', description: 'fill 时的输入文本或 press 时的按键名' },
      },
      required: ['kind', 'selector'],
      additionalProperties: false,
    },
    metadata: { source: 'builtin', permissions: ['fs:write'], dangerous: true },
    execute: async (input) => {
      const kind = input.kind === 'fill' || input.kind === 'press' ? input.kind : 'click';
      const selector = typeof input.selector === 'string' ? input.selector : '';
      const value = typeof input.value === 'string' ? input.value : undefined;
      return JSON.stringify(await service.interact({ kind, selector, value }, sid), null, 2);
    },
  });

  return [snapshot, consoleTool, networkTool, screenshotTool, navigateTool, interactTool];
}
