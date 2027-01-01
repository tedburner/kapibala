/// <reference path="../src/renderer/global.d.ts" />
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { firstWindow, launchDesktop } from './desktop-app.js';
import {
  createIsolatedHome,
  desktopEnvironment,
  startLocalServer,
  stopDesktop,
  writeSettings,
} from './support/desktop.js';
import { replyText, replyToolCalls } from './support/sse.js';
import { expect, test } from './support/test.js';

const entry = path.resolve('.');

import { LspService } from '@kiturone/kapibala-host/internal';

test('只读计划退回后再批准，恢复原权限并在当前项目查看诊断和重建历史', async () => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-plan-');
  const root = path.join(home, '.kapibala/workspaces/default');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'test.ts'), 'const x=1;');
  let count = 0;
  const calls: string[][] = [];
  const model = await startLocalServer(async (req, res) => {
    let body = '';
    for await (const data of req) body += data;
    const input = JSON.parse(body);
    calls.push((input.tools ?? []).map((t: { function: { name: string } }) => t.function.name));
    count++;
    if (count <= 2)
      return replyToolCalls(res, {
        id: `plan-${count}`,
        name: 'exit_plan_mode',
        arguments: { title: `方案 ${count}`, summary: '只读调查', planMarkdown: '检查项目文件' },
      });
    if (count === 3)
      return replyToolCalls(res, {
        id: 'diag',
        name: 'lsp_query',
        arguments: { action: 'diagnostics', file: 'test.ts' },
      });
    if (count === 4)
      return replyToolCalls(res, {
        id: 'history',
        name: 'history_query',
        arguments: { sql: 'SELECT COUNT(*) AS n FROM sessions' },
      });
    replyText(res, `计划已执行 ${body.includes('\\"rows') ? '索引成功' : '检查索引'}`);
  });
  configure(home, model.baseURL, 'Plan');
  const env = desktopEnvironment(home, userData);
  if (process.platform !== 'win32') {
    fs.writeFileSync(
      path.join(home, 'typescript-language-server'),
      `#!${process.execPath}
let s='';
const send=x=>{const t=JSON.stringify({jsonrpc:'2.0',...x});process.stdout.write('Content-Length: '+Buffer.byteLength(t)+'\\r\\n\\r\\n'+t)};
process.stdin.on('data',chunk=>{s+=chunk;
while(s.includes('\\r\\n\\r\\n')){
const i=s.indexOf('\\r\\n\\r\\n'),n=Number(s.slice(16,i));if(s.length<4+i+n)return;
const m=JSON.parse(s.slice(i+4,i+4+n));s=s.slice(i+4+n);
if(m.id===1)send({id:1,result:{capabilities:{}}});
if(m.method==='textDocument/didOpen')send({method:'textDocument/publishDiagnostics',params:{uri:m.params.textDocument.uri,diagnostics:[{severity:1,message:'离线类型检查失败',range:{start:{line:0,character:2},end:{line:0,character:3}}}]}})
}
})
`,
      { mode: 0o755 },
    );
    const old = process.env.PATH;
    env.PATH = home + path.delimiter + old;
    process.env.PATH = env.PATH;
    try {
      new LspService({ projectRoot: root, homeDirectory: home }).approve('typescript');
    } finally {
      process.env.PATH = old;
    }
  }
  const app = await launchDesktop({ args: [entry], env });
  try {
    const page = await firstWindow(app);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.getByRole('textbox', { name: '发送消息' }).fill('规划一次检查');
    await button('发送').click();
    const plan = page.getByTestId('plan-approval-card');
    await expect(plan).toContainText('方案 1');
    expect(calls[0]).toContain('exit_plan_mode');
    expect(calls[0]).not.toContain('write_file');
    await plan.getByLabel('退回修改意见').fill('补充诊断');
    await button('退回改稿').click();
    await expect(plan).toContainText('方案 2');
    await page.getByTestId('plan-approve-btn').click();
    await expect(page.getByText(/计划已执行/).first()).toBeVisible();
    expect(calls[2]).toContain('write_file');
    await page.getByRole('button', { name: /^代码诊断/ }).click();
    const panel = page.getByTestId('lsp-diagnostics-panel');
    await expect(panel).toBeVisible();
    if (process.platform !== 'win32') await expect(panel).toContainText('离线类型检查失败');
    await button('关闭工作台').click();
    await button('记忆索引').click();
    await button('重建索引').click();
    await expect(button('重建索引')).toBeEnabled();
    await expect(page.getByRole('dialog', { name: '项目工作台' })).toContainText('1 个会话');
    await expect(page.getByText('计划已执行 索引成功').first()).toBeVisible();
  } finally {
    await stopDesktop(app);
    await model.close();
    dispose();
  }
});

test('看板自动认领创建持久会话，打回原会话后验收', async () => {
  const { home, userData, dispose } = createIsolatedHome('kpbl-board-');
  const root = path.join(home, '.kapibala/workspaces/default');
  fs.mkdirSync(root, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: home,
        USERPROFILE: home,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
      },
    });
  git('init', '-q', '-b', 'main');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'initial',
  );
  const requests: string[] = [];
  const model = await startLocalServer(async (req, res) => {
    let body = '';
    for await (const data of req) body += data;
    requests.push(body);
    replyText(res, body.includes('补充验证') ? '二次答复' : '首轮答复');
  });
  configure(home, model.baseURL, 'Auto');
  const app = await launchDesktop({ args: [entry], env: desktopEnvironment(home, userData) });
  try {
    const page = await firstWindow(app);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await button('项目看板').click();
    const panel = page.getByRole('dialog', { name: '项目工作台' });
    await expect(panel).toBeVisible();
    expect.soft(await panel.evaluate((el) => el.matches(':modal'))).toBe(true);
    await button('创建项目看板').click();
    const independent = panel.getByRole('switch', { name: '使用独立 Git 工作树' });
    await independent.click();
    await expect(independent).toBeChecked();
    await panel.getByRole('switch', { name: '自动认领' }).click();
    await expect(panel.getByRole('switch', { name: '自动认领' })).toBeChecked();
    const draft = page.getByPlaceholder(/输入需求首行标题/);
    await draft.fill('核对真实会话');
    await draft.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
    await expect(draft).toHaveValue('核对真实会话');
    await button('存草稿').click();
    await expect(page.getByTestId('board-col-todo')).toContainText('核对真实会话');
    expect(requests).toHaveLength(0);
    await button('草稿 → 标待认领').click();
    const review = page.getByTestId('board-col-review');
    await expect(review).toContainText('首轮答复');
    await page.getByPlaceholder('打回修改意见…').fill('补充验证');
    await button('打回原会话').click();
    await expect(review).toContainText('二次答复');
    expect(requests[1]).toContain('首轮答复');
    expect(requests[1]).toContain('补充验证');
    await button('验收通过').click();
    await expect(page.getByTestId('board-col-done')).toContainText('核对真实会话');
    await button('查看会话').click();
    await expect(page.getByText('二次答复').first()).toBeVisible();
    const files = fs
      .readdirSync(path.join(home, '.kapibala/sessions'), { recursive: true })
      .filter((f) => String(f).endsWith('.jsonl'));
    expect(files).toHaveLength(1);
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2);
  } finally {
    await stopDesktop(app);
    await model.close();
    dispose();
  }
});

function configure(home: string, url: string, permissionMode: string) {
  writeSettings(home, {
    permissionMode,
    profiles: [
      {
        id: 'fixture',
        name: '离线测试模型',
        provider: 'openai-compatible',
        modelName: 'fixture',
        baseURL: `${url}/v1`,
        apiKeyEnv: 'FIXTURE_KEY',
        apiKey: 'test-only-v0119-cred',
        contextWindow: 32000,
      },
    ],
    defaultModel: 'fixture',
  });
}
