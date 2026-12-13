/// <reference path="../src/renderer/global.d.ts" />
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Locator, expect, test } from '@playwright/test';
import { desktopLaunchEnv } from '../scripts/launch-env.mjs';
import { launchDesktop, showTestWindows } from './desktop-app.js';

test('全局浮层密度在常规、最窄、最低和最小窗口下保持边界与可操作性', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-visual-'));
  const artifacts = path.resolve('../../.workbuddy/desktop-stage-e');
  fs.mkdirSync(path.join(home, '.kapibala'));
  fs.mkdirSync(artifacts, { recursive: true });
  fs.writeFileSync(
    path.join(home, '.kapibala/settings.json'),
    JSON.stringify({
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
    }),
  );
  const env = desktopLaunchEnv(process.env, {
    KPBL_DESKTOP_E2E: '1',
    KPBL_DESKTOP_HOME: home,
    KPBL_DESKTOP_USER_DATA: path.join(home, 'state'),
  });
  const app = await launchDesktop({ args: [path.resolve('.')], env });
  const page = await app.firstWindow();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const measurements: unknown[] = [];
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
    measurements.push({
      name,
      box,
      window: await page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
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
    await page.evaluate(() => window.kapibala.preferences.update('dark'));
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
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
    for (const [width, height] of [
      [1280, 800],
      [800, 800],
      [1280, 600],
      [800, 600],
    ]) {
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
    fs.rmSync(home, { recursive: true, force: true });
  }
});
