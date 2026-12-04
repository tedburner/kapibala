/// <reference path="../src/renderer/global.d.ts" />
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ElectronApplication, _electron as electron, expect, test } from '@playwright/test';
import { desktopLaunchEnv } from '../scripts/launch-env.mjs';

const entry = path.resolve('.');

function environment(home: string, userData: string): Record<string, string> {
  return desktopLaunchEnv(process.env, {
    KPBL_DESKTOP_E2E: '1',
    KPBL_DESKTOP_HOME: home,
    KPBL_DESKTOP_USER_DATA: userData,
  });
}

async function stop(app: ElectronApplication) {
  const closed = app.waitForEvent('close', { timeout: 30_000 });
  await app.evaluate(({ app }) => app.quit()).catch(() => {});
  await closed;
}

/** 统一按减少动效启动；库浮层入场位移会让自动化点击落在移动前的坐标。 */
async function firstWindow(app: ElectronApplication) {
  const page = await app.firstWindow();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  return page;
}

test.describe
  .serial('资源管理面板', () => {
    let home: string;
    let userData: string;
    let app: ElectronApplication;
    let page: ReturnType<typeof firstWindow> extends Promise<infer T> ? T : never;

    test.beforeEach(async () => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-electron-resource-'));
      userData = path.join(home, 'desktop-state');
      execFileSync('git', ['init', '--quiet', home]);
      app = await electron.launch({ args: [entry], env: environment(home, userData) });
      page = await firstWindow(app);
      await expect(page.getByRole('button', { name: '打开设置' })).toBeVisible();
    });

    test.afterEach(async () => {
      await stop(app);
      fs.rmSync(home, { recursive: true, force: true });
    });

    test('空态、新增 stdio 服务器与校验拒绝', async () => {
      await page.getByRole('button', { name: '打开设置' }).click();
      await page.getByRole('tab', { name: 'MCP 服务' }).click();
      // 空态：无任何配置时不报错，展示空态文案
      await expect(page.getByText('未配置任何 MCP 服务器。')).toBeVisible();
      // 新增 http 服务器且缺 url：宿主层事务拒绝，错误反馈可见且配置文件不变
      await page.getByRole('button', { name: '新增服务器' }).click();
      await page.getByLabel('名称').fill('broken');
      await page.getByLabel('传输类型').click();
      await page.getByRole('option', { name: 'HTTP（远程端点）' }).click();
      await page.getByRole('button', { name: '保存' }).click();
      // 面板内可见的拒绝原因（错误横幅被模态弹窗遮住，资源面板有本地错误条）
      await expect(page.getByRole('alert')).toContainText('必须提供端点 URL');
      expect(fs.existsSync(path.join(home, '.kapibala/mcp.json'))).toBe(false);
      // 改为合法 stdio 并保存：清单出现且 mcp.json 落盘
      await page.getByLabel('传输类型').click();
      await page.getByRole('option', { name: 'stdio（本地命令）' }).click();
      await page.getByLabel('启动命令').fill('node resource-e2e-server.js');
      await page.getByRole('button', { name: '保存' }).click();
      await expect(page.getByText('resource-e2e-server.js')).toBeVisible();
      const config = JSON.parse(fs.readFileSync(path.join(home, '.kapibala/mcp.json'), 'utf8')) as {
        mcpServers: Record<string, { command?: string; enabled?: boolean }>;
      };
      // 第一次保存（http 缺 url）被拒绝，第二次（合法 stdio）以同一名称落盘
      expect(config.mcpServers.broken?.command).toBe('node resource-e2e-server.js');
      expect(config.mcpServers.broken?.enabled).toBe(true);

      const proofDir = path.resolve('test-results/visual-proof');
      fs.mkdirSync(proofDir, { recursive: true });
      await page.screenshot({
        path: path.join(proofDir, 'resource-mcp-panel.png'),
        animations: 'disabled',
      });
    });

    test('项目记忆创建同名笔记时保留原文和未保存的索引草稿', async () => {
      await page.getByRole('button', { name: '打开设置' }).click();
      await page.getByRole('tab', { name: '记忆', exact: true }).click();
      const memory = page.getByRole('tabpanel', { name: '记忆', exact: true });
      await expect(memory.getByText('工作区：默认空间。')).toBeVisible();

      await memory.getByRole('button', { name: '创建 MEMORY.md', exact: true }).click();
      const index = memory.getByRole('textbox', { name: '编辑 MEMORY.md', exact: true });
      await index.fill('# 已存主索引');
      await memory.getByRole('button', { name: '保存 MEMORY.md', exact: true }).click();
      await expect(index).toBeEnabled();
      await index.fill('# 尚未保存的草稿');

      const create = memory.getByRole('button', { name: '新建主题笔记', exact: true });
      const dialog = page.getByRole('dialog', { name: '新建主题笔记', exact: true });
      await create.click();
      await dialog.getByRole('textbox', { name: '文件名', exact: true }).fill('decisions');
      await dialog.getByRole('textbox', { name: '正文', exact: true }).fill('# 原始笔记');
      await dialog.getByRole('button', { name: '创建笔记', exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(memory.getByText('decisions.md', { exact: true })).toBeVisible();
      await expect(index).toHaveValue('# 尚未保存的草稿');

      await create.click();
      await dialog.getByRole('textbox', { name: '文件名', exact: true }).fill('decisions.md');
      await dialog.getByRole('textbox', { name: '正文', exact: true }).fill('# 第二份草稿');
      await dialog.getByRole('button', { name: '创建笔记', exact: true }).click();
      await expect(dialog.getByRole('alert')).toContainText('已有同名记忆文件');
      await expect(dialog.getByRole('textbox', { name: '正文', exact: true })).toHaveValue(
        '# 第二份草稿',
      );
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await memory.getByRole('button', { name: '编辑', exact: true }).click();
      await expect(
        page
          .getByRole('dialog', { name: '编辑主题笔记 · decisions.md', exact: true })
          .getByRole('textbox', { name: '编辑 decisions.md', exact: true }),
      ).toHaveValue('# 原始笔记');
    });

    test('长技能清单中打开可见的导入面板，并按目标作用域重算冲突', async () => {
      const extSkill = path.join(home, '.claude/skills/ext-review');
      fs.mkdirSync(extSkill, { recursive: true });
      fs.writeFileSync(
        path.join(extSkill, 'SKILL.md'),
        '---\nname: ext-review\ndescription: 跨工具导入验收技能\nmodel: claude-sonnet\n---\nReview body.',
      );
      // 预先仅在全局目录放入同名技能，项目空间尚无同名技能
      const globalTarget = path.join(home, '.kapibala/skills/ext-review');
      fs.mkdirSync(globalTarget, { recursive: true });
      fs.writeFileSync(
        path.join(globalTarget, 'SKILL.md'),
        '---\nname: ext-review\ndescription: 既有全局副本\n---\nOld.',
      );
      for (let index = 0; index < 24; index += 1) {
        const name = `installed-${index.toString().padStart(2, '0')}`;
        const dir = path.join(home, '.kapibala/skills', name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'SKILL.md'),
          `---\nname: ${name}\ndescription: 既有技能\n---\nOld.`,
        );
      }

      await page.getByRole('button', { name: '打开设置' }).click();
      await page.getByRole('tab', { name: '技能', exact: true }).click();
      await expect(page.getByText('installed-23', { exact: true })).toBeVisible();
      // 技能区块的「从其它工具导入」按钮（MCP 区块同名按钮带 aria-label="从其它工具导入 MCP"）
      const trigger = page.getByRole('button', { name: '从其它工具导入', exact: true });
      await trigger.click();
      const panel = page.getByRole('region', { name: '从其它工具导入技能' });
      const close = panel.getByRole('button', { name: '关闭导入' });
      await expect(close).toBeInViewport();
      await expect(panel.getByRole('heading', { name: '从其它工具导入技能' })).toBeFocused();
      await expect(panel.getByText(/已存在（将跳过）/)).toBeVisible();

      // 切换目标作用域为「项目（需信任）」后重新扫描，项目目录无同名技能，冲突提示消失
      await panel.getByLabel('目标作用域').click();
      await page.getByRole('option', { name: '项目（需信任）' }).click();
      await expect(panel.getByText('ext-review', { exact: true })).toBeVisible();
      await expect(panel.getByText(/已存在（将跳过）/)).toHaveCount(0);

      const proofDir = path.resolve('test-results/visual-proof');
      fs.mkdirSync(proofDir, { recursive: true });
      await page.screenshot({
        path: path.join(proofDir, 'resource-skill-import-drawer.png'),
        animations: 'disabled',
      });
      await close.click();
      await expect(panel).toHaveCount(0);
      await expect(trigger).toBeFocused();
    });

    test('启停开关写回配置文件', async () => {
      const file = path.join(home, '.kapibala/mcp.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({ mcpServers: { demo: { type: 'stdio', command: 'demo-cmd' } } }),
      );
      await page.getByRole('button', { name: '打开设置' }).click();
      await page.getByRole('tab', { name: 'MCP 服务' }).click();
      await expect(page.getByText('demo-cmd')).toBeVisible();
      const toggle = page.getByRole('switch', { name: '启用 demo', exact: true });
      await expect(toggle).toBeEnabled();
      await toggle.click();
      // 点击与宿主写回是异步链路：轮询文件直到反映变更，避免固定延时竞态；
      // Windows runner 磁盘与 Host 往返更慢，放宽默认 5 秒轮询窗口。
      await expect
        .poll(
          () => {
            try {
              const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as {
                mcpServers?: Record<string, { enabled?: boolean }>;
              };
              return saved.mcpServers?.demo?.enabled;
            } catch {
              return undefined;
            }
          },
          { timeout: 15_000 },
        )
        .toBe(false);
    });
  });
