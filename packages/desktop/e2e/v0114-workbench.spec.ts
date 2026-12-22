/// <reference path="../src/renderer/global.d.ts" />
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { SessionManager } from '@kiturone/kapibala';
import type { ElectronApplication } from '@playwright/test';
import { firstWindow, launchDesktop } from './desktop-app.js';
import { createIsolatedHome, desktopEnvironment, stopDesktop } from './support/desktop.js';
import { expect, test } from './support/test.js';

const entry = path.resolve('.');

test.describe
  .serial('v0.1.14 工作台核心闭环：直接归档撤销、排序持久化与设置快捷入口', () => {
    let home: string;
    let userData: string;
    let dispose: () => void;
    let app: ElectronApplication;
    let page: ReturnType<typeof firstWindow> extends Promise<infer T> ? T : never;

    test.beforeEach(async () => {
      const isolated = createIsolatedHome('kpbl-electron-v0114-');
      home = isolated.home;
      userData = isolated.userData;
      dispose = isolated.dispose;

      const defaultRoot = path.join(home, '.kapibala', 'workspaces', 'default');
      fs.mkdirSync(defaultRoot, { recursive: true });
      execFileSync('git', ['init', '--quiet', defaultRoot]);
      execFileSync('git', ['-C', defaultRoot, 'config', 'user.email', 'e2e@kapibala.local']);
      execFileSync('git', ['-C', defaultRoot, 'config', 'user.name', 'Kapibala E2E']);
      fs.writeFileSync(path.join(defaultRoot, 'hello.txt'), 'hello v0.1.14\n', 'utf8');
      execFileSync('git', ['-C', defaultRoot, 'add', 'hello.txt']);
      execFileSync('git', ['-C', defaultRoot, 'commit', '-m', 'init']);
      fs.writeFileSync(path.join(defaultRoot, 'hello.txt'), 'hello v0.1.14 edited\n', 'utf8');

      // 预置一条可归档历史会话
      const seeded = await new SessionManager({
        workspaceRoot: defaultRoot,
        projectRootMode: 'exact',
        homeDirectory: home,
      }).create();
      await seeded.store.append({
        role: 'user',
        content: [{ type: 'text', text: '快速清理测试会话' }],
      });
      await seeded.release();

      app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
      page = await firstWindow(app);
      await expect(page.getByRole('button', { name: '打开设置' })).toBeVisible();
    });

    test.afterEach(async () => {
      await stopDesktop(app);
      dispose();
    });

    test('会话行 hover 直接归档并弹出撤销 Toast，点击撤销后恢复到活跃列表', async () => {
      const sessionTitle = page.getByRole('button', { name: '快速清理测试会话', exact: true });
      await expect(sessionTitle).toBeVisible();

      // hover 展开尾槽双图标按钮，直接点击归档图标（无需二次确认弹窗）
      await sessionTitle.hover();
      const quickArchive = page.getByRole('button', { name: /归档.*快速清理测试会话/ }).first();
      await expect(quickArchive).toBeVisible();
      await quickArchive.click();

      // 活跃列表中隐藏，底部浮现撤销 Toast
      await expect(page.getByRole('button', { name: '快速清理测试会话', exact: true })).toHaveCount(
        0,
      );
      const undoButton = page.getByRole('button', { name: '撤销' });
      await expect(undoButton).toBeVisible();

      // 点击撤销后立即恢复回活跃列表
      await undoButton.click();
      await expect(
        page.getByRole('button', { name: '快速清理测试会话', exact: true }),
      ).toBeVisible();
    });

    test('项目排序偏好经 preferences IPC 持久化写入 Main desktop-state.json 且可读回', async () => {
      const idB = '22222222-2222-4222-8222-222222222222';
      const idA = '11111111-1111-4111-8111-111111111111';
      await page.evaluate(
        async ({ order }) => {
          await window.kapibala.preferences.update({
            general: {
              workspaceSort: { mode: 'recent', manualOrder: order },
            },
          });
        },
        { order: [idB, idA] },
      );

      const statePath = path.join(userData, 'desktop-state.json');
      await expect
        .poll(
          () => {
            try {
              const saved = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
                general?: { workspaceSort?: { mode?: string; manualOrder?: string[] } };
              };
              return saved.general?.workspaceSort;
            } catch {
              return undefined;
            }
          },
          { timeout: 10_000 },
        )
        .toEqual({ mode: 'recent', manualOrder: [idB, idA] });

      const readBack = await page.evaluate(() => window.kapibala.preferences.read());
      expect(readBack.general.workspaceSort).toEqual({
        mode: 'recent',
        manualOrder: [idB, idA],
      });
    });

    test('设置首屏快捷入口（UX-5）可直达默认模型与外部代理配置页', async () => {
      await page.getByRole('button', { name: '打开设置' }).click();
      await expect(page.getByText('首屏快捷入口')).toBeVisible();

      await page
        .getByRole('button', { name: /配置模型|管理模型/ })
        .first()
        .click();
      await expect(page.getByRole('tab', { name: '模型与服务商', selected: true })).toBeVisible();
      await page.getByRole('tab', { name: '常规', exact: true }).click();

      // 点击直达外部代理设置
      const externalShortcut = page
        .locator('.kpbl-settings-stack')
        .getByRole('button', { name: /连接外部代理|管理外部代理/ })
        .first();
      await expect(externalShortcut).toBeVisible();
      await externalShortcut.click();
      await expect(page.getByRole('tab', { name: '外部代理', selected: true })).toBeVisible();
    });
  });
