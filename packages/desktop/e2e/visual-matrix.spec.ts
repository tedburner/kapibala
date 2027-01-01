/// <reference path="../src/renderer/global.d.ts" />
import fs from 'node:fs';
import path from 'node:path';
import type { Locator } from '@playwright/test';
import { firstWindow, launchDesktop, showTestWindows } from './desktop-app.js';
import {
  createIsolatedHome,
  desktopEnvironment,
  testArtifacts,
  writeSettings,
} from './support/desktop.js';
import {
  inspectButtonAlignment,
  inspectControlClashes,
  inspectInkClips,
  measureThemeSwitchFrames,
} from './support/layout-guards.js';
import { expect, test } from './support/test.js';

/** 支持本地通过 `KPBL_E2E_VIEWPORTS=800x600,1280x800` 窄化视口矩阵以加速复现。 */
function resolveViewportMatrix(): Array<[number, number]> {
  const raw = process.env.KPBL_E2E_VIEWPORTS?.trim();
  if (!raw) {
    return [
      [1280, 800],
      [800, 800],
      [1280, 600],
      [800, 600],
    ];
  }
  const parsed = raw
    .split(',')
    .map((entry) => entry.trim().match(/^(\d+)x(\d+)$/i))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map((match): [number, number] => [Number(match[1]), Number(match[2])]);
  return parsed.length > 0 ? parsed : [[1280, 800]];
}

// biome-ignore lint/correctness/noEmptyPattern: Playwright 要求首参为对象解构，用例输出目录经第二参 testInfo 读取
test('全局浮层密度在常规、最窄、最低和最小窗口下保持边界与可操作性', async ({}, testInfo) => {
  const { home, dispose } = createIsolatedHome('kpbl-visual-');
  const artifacts = testArtifacts(testInfo);
  writeSettings(home, {
    profiles: [
      {
        id: 'fixture',
        name: '本地界面验收',
        provider: 'openai-compatible',
        modelName: 'fixture',
        baseURL: 'http://127.0.0.1:1/v1',
        apiKeyEnv: 'FIXTURE_KEY',
        apiKey: 'test-only-visual-fixture',
        contextWindow: 32000,
      },
    ],
    defaultModel: 'fixture',
  });
  const env = desktopEnvironment(home, path.join(home, 'state'));
  const app = await launchDesktop({ args: [path.resolve('.')], env });
  const page = await firstWindow(app);
  const measurements: unknown[] = [];
  // 可访问名称和 title 都会保留原文，需检查标签本身及换行后所在按钮是否真的容得下。
  async function checkSettingsLabels(settings: Locator) {
    const labels = settings.locator('.kpbl-settings-tab-label');
    await expect(labels.first()).toBeVisible();
    const clipped = await labels.evaluateAll((nodes) =>
      nodes
        .filter((label) => {
          const tab = label.closest('[role="tab"]')!;
          return [label, tab].some(
            (el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1,
          );
        })
        .map((label) => label.textContent),
    );
    expect.soft(clipped, '最小窗口下设置导航应完整显示，可换行').toEqual([]);
  }
  async function checkSurface(surface: Locator, name: string, expectedMaxWidth?: number) {
    await expect(surface).toBeVisible();
    await expect
      .poll(async () =>
        surface.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      )
      .toBe(true);
    const box = await surface.boundingBox();
    expect(box).not.toBeNull();
    if (expectedMaxWidth !== undefined) {
      expect(box!.width).toBeLessThanOrEqual(expectedMaxWidth + 1);
    }
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    // Windows 分数缩放下 innerWidth/innerHeight 取整，而 fixed/dialog 的亚像素盒宽可能高出 <1px。
    expect(box!.x + box!.width).toBeLessThanOrEqual((await page.evaluate(() => innerWidth)) + 1);
    expect(box!.y + box!.height).toBeLessThanOrEqual((await page.evaluate(() => innerHeight)) + 1);
    const clashes = await inspectControlClashes(surface);
    expect(clashes.count, `${name}: 未检测到可见交互控件`).toBeGreaterThan(0);
    expect(clashes.crossed, `${name}: 交互控件发生几何重叠`).toEqual([]);
    expect(clashes.covered, `${name}: 交互控件中心点被遮挡`).toEqual([]);
    const inkClips = await inspectInkClips(surface);
    expect(inkClips.clipped, `${name}: 单行文本字形被祖先 overflow-y 裁切`).toEqual([]);
    const buttonAlignment = await inspectButtonAlignment(surface);
    expect(buttonAlignment.misaligned, `${name}: 单行按钮文字垂直偏心或溢出`).toEqual([]);
    measurements.push({
      name,
      box,
      window: await page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
      controls: clashes.count,
      inkChecked: inkClips.checked,
      buttonsChecked: buttonAlignment.checked,
    });
  }
  try {
    // 操作、命令面板入口和空间树在正常尺寸与最小窗口的展开/折叠状态下保持可达。
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 800));
    if (process.platform !== 'darwin') {
      const menuBarVisible = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].isMenuBarVisible(),
      );
      expect(menuBarVisible).toBe(false);
    }
    const inlineRail = page.locator('aside.kpbl-nav-rail').first();
    if (process.platform === 'darwin') {
      await expect(inlineRail.locator('.kpbl-rail-brand')).toHaveCount(0);
    } else {
      await expect(inlineRail.locator('.kpbl-rail-wordmark')).toHaveText('Kapibala');
    }
    const cmdTrigger = inlineRail.getByRole('button', { name: '搜索或运行命令', exact: true });
    await expect(cmdTrigger).toBeVisible();
    await expect(inlineRail.getByRole('button', { name: '新建对话', exact: true })).toBeVisible();
    const geometry = await inlineRail.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const trigger = element
        .querySelector('button[aria-label="搜索或运行命令"]')!
        .getBoundingClientRect();
      return { width: bounds.width, triggerWidth: trigger.width };
    });
    // UI 2.0 展开导航轨固定 248px（--kpbl-rail-width），搜索入口为 28px 纯图标按钮并与顶栏动作并排。
    expect(geometry.width).toBeCloseTo(248, 0);
    expect(geometry.triggerWidth).toBeCloseTo(28, 0);
    const automation = inlineRail.getByRole('button', { name: '自动化与定时任务', exact: true });
    await expect(automation).toHaveText('自动化');
    await expect(automation.locator('svg')).toBeVisible();
    const automationBox = (await automation.boundingBox())!;
    const projects = inlineRail.getByText('工作区', { exact: true });
    expect(automationBox.y + automationBox.height).toBeLessThanOrEqual(
      (await projects.boundingBox())!.y,
    );
    // 可访问名称在文字被网格挤到零宽时仍然存在，需直接验证标题文字。
    await expect(inlineRail.locator('.kpbl-space-toggle > span').first()).toBeVisible();
    await inlineRail.getByRole('button', { name: '添加项目工作区' }).click();
    const creation = page.getByRole('dialog', { name: '创建项目', exact: true });
    const nameInput = creation.getByRole('textbox', { name: '项目名称' });
    await nameInput.click();
    await expect(nameInput).toBeFocused();
    await page.keyboard.type('example');
    await expect(nameInput).toHaveValue('example');
    await creation.getByRole('button', { name: '取消' }).click();
    await expect(creation).toBeHidden();
    await page.screenshot({
      path: path.join(artifacts, 'sidebar-light-1280.png'),
      animations: 'disabled',
    });
    // 创建项目对话框关闭后，先等操作恢复，避免把按钮由禁用变为可用计入主题过渡。
    await expect(page.getByRole('button', { name: /会话空间：|选择空间/ })).toBeEnabled();
    await expect(page.getByRole('button', { name: /会话模式/ })).toBeEnabled();
    const themeFrames = await measureThemeSwitchFrames(page, async () => {
      await page.evaluate(() => window.kapibala.preferences.update('dark'));
      await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    });
    expect(themeFrames.changedCount, '切换深色主题时页面应有可见元素变色').toBeGreaterThan(0);
    expect(themeFrames.late, '主题切换应在首帧同步到位，不应有局部区域滞后变色').toEqual([]);
    await page.screenshot({
      path: path.join(artifacts, 'sidebar-dark-1280.png'),
      animations: 'disabled',
    });
    await page.evaluate(() => window.kapibala.preferences.update('light'));
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(800, 600));
    // 800px 落入 minimal 视口档：内联轨自动收起为 52px 图标轨，点击展开为覆盖抽屉。
    await expect(inlineRail).toHaveAttribute('data-collapsed', 'true');
    await expect(automation).toHaveAttribute('data-tooltip', '自动化');
    await automation.click();
    await expect(automation).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('region', { name: '自动化与定时任务' })).toBeVisible();
    await automation.click();
    await expect(automation).toHaveAttribute('aria-pressed', 'false');
    const hostButton = inlineRail.getByRole('button', { name: '主机', exact: true });
    await hostButton.click();
    await checkSurface(page.getByRole('region', { name: '主机', exact: true }), 'hosts-800');
    await page.keyboard.press('Escape');
    await expect(hostButton).toBeFocused();
    expect(
      await inlineRail.evaluate((element) => element.getBoundingClientRect().width),
    ).toBeCloseTo(52, 0);
    await inlineRail.getByRole('button', { name: '展开或收起侧栏' }).click();
    const drawerRail = page.locator('aside.kpbl-nav-rail[data-drawer="true"]');
    await expect(drawerRail).toBeVisible();
    await expect(drawerRail.getByRole('button', { name: '主机', exact: true })).toBeVisible();
    await expect(drawerRail.getByRole('button', { name: '自动化与定时任务' })).toHaveText('自动化');
    await expect(drawerRail.getByRole('button', { name: '新建对话', exact: true })).toBeVisible();
    await page.screenshot({
      path: path.join(artifacts, 'sidebar-expanded-800.png'),
      animations: 'disabled',
    });
    await drawerRail.getByRole('button', { name: '展开或收起侧栏' }).click();
    await expect(drawerRail).toHaveCount(0);
    await expect(inlineRail.getByRole('button', { name: '新建对话', exact: true })).toBeVisible();
    await page.screenshot({
      path: path.join(artifacts, 'sidebar-collapsed-800.png'),
      animations: 'disabled',
    });
    // 在四档视口矩阵下测量项目创建模态框、壳内设置舞台（region[name="设置中心"]）与完全访问确认框。
    for (const [width, height] of resolveViewportMatrix()) {
      await app.evaluate(
        ({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setSize(w, h),
        [width, height],
      );
      const homeStage = page.getByRole('region', { name: '新建对话启动台' });
      await expect(homeStage.locator('.kpbl-starter-card')).toHaveCount(0);
      await expect
        .poll(() =>
          homeStage.evaluate((element) => {
            const title = element.querySelector('h1')?.getBoundingClientRect();
            const input = element.querySelector('.kpbl-omni-card')?.getBoundingClientRect();
            if (!title || !input) return false;
            const bottomGap = element.getBoundingClientRect().bottom - input.bottom;
            return title.bottom < input.top && bottomGap >= 0 && bottomGap <= 24;
          }),
        )
        .toBe(true);
      await page.getByRole('button', { name: /会话空间：|选择空间/ }).click();
      await page.getByRole('menuitem', { name: '新建项目' }).click();
      const dialog = page.getByRole('dialog', { name: '创建项目', exact: true });
      await checkSurface(dialog, `create-${width}-${height}`, 460);
      // Playwright 的页面点击会绕过 Electron 原生拖拽命中测试，单独校验拖拽区下沿。
      const titlebar = homeStage.locator('.kpbl-drag');
      await expect(titlebar).toHaveCSS('-webkit-app-region', 'no-drag');
      const dragBox = (await titlebar.boundingBox())!;
      expect(dragBox.y + dragBox.height).toBeLessThanOrEqual((await dialog.boundingBox())!.y);
      await page.getByRole('button', { name: '关闭创建项目', exact: true }).click();
      await expect(titlebar).toHaveCSS('-webkit-app-region', 'drag');
      const railWasCollapsed = await inlineRail.getAttribute('data-collapsed');
      await inlineRail.getByRole('button', { name: '打开设置', exact: true }).click();
      const settings = page.getByRole('region', { name: '设置中心', exact: true });
      await expect(inlineRail).toBeHidden();
      await checkSurface(settings, `settings-${width}-${height}`);
      expect((await settings.boundingBox())?.x).toBe(0);
      const actualInnerWidth = await page.evaluate(() => innerWidth);
      expect(
        await settings
          .locator('.kpbl-settings-rail')
          .evaluate((element) => element.getBoundingClientRect().width),
      ).toBeCloseTo(actualInnerWidth < 860 ? 164 : 216, 0);
      await settings.getByRole('tab', { name: '模型与服务商', exact: true }).click();
      await checkSurface(settings, `providers-${width}-${height}`);
      await settings.getByRole('tab', { name: '常规', exact: true }).click();
      await checkSurface(settings, `general-${width}-${height}`);
      await page.screenshot({
        path: path.join(artifacts, `settings-${width}-${height}.png`),
        animations: 'disabled',
      });
      await page.keyboard.press('ControlOrMeta+b');
      await expect(inlineRail).toBeHidden();
      await settings.getByRole('button', { name: '返回工作台', exact: true }).click();
      await expect(inlineRail).toBeVisible();
      expect(await inlineRail.getAttribute('data-collapsed')).toBe(railWasCollapsed);
      await expect(drawerRail).toBeHidden();
    }
    await inlineRail.getByRole('button', { name: '新建对话', exact: true }).click();
    await page.getByRole('button', { name: /会话模式/ }).click();
    await page.getByRole('menuitemradio', { name: /完全访问/ }).click();
    await checkSurface(
      page.getByRole('dialog', { name: '启用完全访问？', exact: true }),
      'full-access',
      460,
    );
    await page.getByRole('button', { name: '取消完全访问', exact: true }).click();
    await test.step('英文界面最小窗口（800×600）布局与几何不变量巡检', async () => {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(800, 600));
      await inlineRail.getByRole('button', { name: '打开设置', exact: true }).click();
      const settingsZh = page.getByRole('region', { name: '设置中心', exact: true });
      await expect(settingsZh).toBeVisible();
      await checkSettingsLabels(settingsZh);
      await settingsZh.getByRole('combobox', { name: '界面语言', exact: true }).click();
      await page.getByRole('option', { name: 'English', exact: true }).click();
      const settingsEn = page.getByRole('region', { name: 'Settings Center', exact: true });
      await expect(settingsEn.getByRole('tab', { name: 'General', exact: true })).toBeVisible();
      await checkSurface(settingsEn, 'en-settings-general-800-600');
      await settingsEn.getByRole('tab', { name: 'Models & Providers', exact: true }).click();
      await checkSurface(settingsEn, 'en-settings-providers-800-600');
      await checkSettingsLabels(settingsEn);
      // 仅核对隔离目录中的内置服务商和控件，用户命名的模型允许保留中文。
      const toolbar = settingsEn.locator('.kpbl-providers-toolbar');
      const search = toolbar.getByRole('searchbox');
      const vendors = settingsEn.locator('.kpbl-vendor-list');
      await expect(vendors.getByText('OpenAI', { exact: true })).toBeVisible();
      expect.soft(await search.getAttribute('placeholder')).toMatch(/search/i);
      expect.soft(await search.getAttribute('aria-label')).toMatch(/search/i);
      expect.soft(await toolbar.getByRole('button').innerText()).toMatch(/add|new/i);
      expect.soft(await vendors.textContent()).not.toMatch(/\p{Script=Han}/u);
      const credentials = settingsEn
        .locator('.kpbl-vendor-detail .kpbl-setting-section-head')
        .first();
      expect.soft(await credentials.innerText()).not.toMatch(/\p{Script=Han}/u);
      const back = settingsEn.locator('.kpbl-settings-back-btn svg');
      expect.soft((await back.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(12);
      const custom = vendors.getByText('Custom endpoints', { exact: true });
      expect
        .soft(await custom.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(1);
      await page.screenshot({
        path: path.join(artifacts, 'settings-en-800-600.png'),
        animations: 'disabled',
      });
      await page.evaluate(() => window.kapibala.preferences.update('dark'));
      await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
      await page.screenshot({
        path: path.join(artifacts, 'settings-en-dark-800-600.png'),
        animations: 'disabled',
      });
      await page.evaluate(() => window.kapibala.preferences.update('light'));
      await expect(page.locator('html')).toHaveAttribute('data-mode', 'light');
      // 缩放改变 CSS 视口，验证真实导航和内容区，而非仅检查禁止溢出的外壳。
      const originalZoom = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].webContents.getZoomFactor(),
      );
      const initialWidth = await page.evaluate(() => innerWidth);
      for (const factor of [1.25, 1.5, 1]) {
        await app.evaluate(
          ({ BrowserWindow }, zoom) =>
            BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(zoom),
          originalZoom * factor,
        );
        await expect
          .poll(async () =>
            Math.abs((await page.evaluate(() => innerWidth)) - initialWidth / factor),
          )
          .toBeLessThan(2);
        if (factor === 1) continue;
        await checkSettingsLabels(settingsEn);
        const main = settingsEn.locator('.kpbl-settings-main');
        expect
          .soft(await main.evaluate((el) => el.scrollWidth - el.clientWidth))
          .toBeLessThanOrEqual(1);
        // DevTools 在非 1 倍缩放下会裁切右下角，直接读取窗口的完整像素。
        const captured = await app.evaluate(async ({ BrowserWindow }) =>
          (await BrowserWindow.getAllWindows()[0].webContents.capturePage())
            .toPNG()
            .toString('base64'),
        );
        fs.writeFileSync(
          path.join(artifacts, `settings-en-zoom-${factor}.png`),
          Buffer.from(captured, 'base64'),
        );
      }
      await settingsEn.getByRole('button', { name: 'Back to Workspace', exact: true }).click();
      await expect(inlineRail).toBeVisible();
      await inlineRail.getByRole('button', { name: 'Toggle Sidebar', exact: true }).click();
      const drawerRailEn = page.locator('aside.kpbl-nav-rail[data-drawer="true"]');
      await checkSurface(drawerRailEn, 'en-drawer-rail-800-600');
      await drawerRailEn.getByRole('button', { name: 'Toggle Sidebar', exact: true }).click();
      await expect(drawerRailEn).toHaveCount(0);
    });
    if (!showTestWindows) {
      const windowState = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((window) => ({
          visible: window.isVisible(),
          focused: window.isFocused(),
        })),
      );
      // Windows 后台模式为规避 Chromium 对隐藏窗口的合成节流，会把窗口移到屏幕外并 showInactive；
      // 其他平台仍保持完全隐藏。两种形态都必须不抢焦点，这才是要守的契约。
      expect(windowState).toEqual([{ visible: process.platform === 'win32', focused: false }]);
    }
    // 标题栏的常驻审批计数已移除，空审批队列没有可触达的打开路径；500px 宽度基线
    // 改由 desktop.spec 在真实审批弹出时断言，这里不再截空队列。
    const closed = app.waitForEvent('close');
    await app.evaluate(({ app }) => app.quit());
    await closed;
    fs.writeFileSync(
      path.join(artifacts, 'visual-measurements.json'),
      JSON.stringify(measurements, null, 2),
    );
  } finally {
    await app.close().catch(() => {});
    dispose();
  }
});
