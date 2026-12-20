import { test as base, expect } from '@playwright/test';
import { attachFailureDiagnostics, resetDiagnostics } from '../desktop-app.js';

/**
 * 桌面 e2e 的统一 `test` 入口：通过自动夹具在失败时归档主进程与渲染层日志。
 *
 * 使用约束：e2e 与 packaged-e2e 的 spec 必须从这里导入 `test` / `expect`，
 * 直接导入 `@playwright/test` 会让失败诊断静默失效（`pnpm check-desktop` 会拦截）。
 * 取舍：诊断 fixture 为 auto，不需要任何用例声明参数；维护在进程内的日志缓冲
 * 每个测试前后归零，配合单 worker 模型避免跨用例串日志。
 */
export const test = base.extend<{ diagnostics: undefined }>({
  diagnostics: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright 夹具以空解构声明零依赖
    async ({}, use, testInfo) => {
      resetDiagnostics();
      try {
        await use(undefined);
      } finally {
        if (testInfo.status !== testInfo.expectedStatus) {
          await attachFailureDiagnostics(testInfo);
        }
        resetDiagnostics();
      }
    },
    { auto: true },
  ],
});

export { expect };
