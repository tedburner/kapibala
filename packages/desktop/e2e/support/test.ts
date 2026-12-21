import { type TestInfo, test as base, expect } from '@playwright/test';
import { attachFailureDiagnostics, collectPageErrors, resetDiagnostics } from '../desktop-app.js';

/** 显式放行未捕获 `pageerror` 的测试标注键，仅限刻意注入渲染层异常的负向用例使用。 */
const ALLOW_PAGE_ERRORS_ANNOTATION = 'allow-page-errors';

/**
 * 为刻意触发渲染层未捕获 `pageerror` 的负向用例登记豁免并记录原因。
 *
 * 前置约束：必须在用例体内调用，普通用例禁止调用以保持全量 `pageerror` 零容忍门禁。
 */
export function allowPageErrors(testInfo: TestInfo, reason: string): void {
  testInfo.annotations.push({ type: ALLOW_PAGE_ERRORS_ANNOTATION, description: reason });
}

/**
 * 桌面 e2e 的统一 `test` 入口：通过自动夹具在用例收尾时强制断言无未捕获 `pageerror`，
 * 并在失败时归档主进程与渲染层日志。
 *
 * 使用约束：e2e 与 packaged-e2e 的 spec 必须从这里导入 `test` / `expect`，
 * 直接导入 `@playwright/test` 会让 `pageerror` 门禁与失败诊断静默失效（`pnpm check-desktop` 会拦截）。
 * 取舍：诊断 fixture 为 auto，不需要任何用例声明参数；维护在进程内的日志缓冲
 * 每个测试前后归零，配合单 worker 模型避免跨用例串日志。
 */
export const test = base.extend<{ diagnostics: undefined }>({
  diagnostics: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright 夹具以空解构声明零依赖
    async ({}, use, testInfo) => {
      resetDiagnostics();
      let unexpectedPageErrors: string[] = [];
      try {
        await use(undefined);
        const allowed = testInfo.annotations.some(
          (item) => item.type === ALLOW_PAGE_ERRORS_ANNOTATION,
        );
        if (testInfo.status === testInfo.expectedStatus && !allowed) {
          unexpectedPageErrors = collectPageErrors();
          expect(
            unexpectedPageErrors,
            '渲染层出现未捕获 pageerror（若用例刻意触发，请显式调用 allowPageErrors）',
          ).toEqual([]);
        }
      } finally {
        if (testInfo.status !== testInfo.expectedStatus || unexpectedPageErrors.length > 0) {
          await attachFailureDiagnostics(testInfo);
        }
        resetDiagnostics();
      }
    },
    { auto: true },
  ],
});

export { expect };
