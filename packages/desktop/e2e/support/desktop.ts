import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { ElectronApplication, TestInfo } from '@playwright/test';
import { desktopLaunchEnv } from '../../scripts/launch-env.mjs';

/**
 * 桌面 e2e 共享夹具：隔离 home、全局配置落盘、Electron 退出与本地 HTTP 桩服务。
 *
 * 设计取舍：只收口每个用例重复且有生命周期约束的样板（临时目录、settings.json 写入、
 * 服务器监听/关闭、应用退出），不封装断言 DSL；用例正文仍直接操作真实页面与真实响应。
 */

/** 构造隔离 Electron 启动环境；额外变量（如诊断包导出路径）经 `extra` 显式登记。 */
export function desktopEnvironment(
  home: string,
  userData: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return desktopLaunchEnv(process.env, {
    KPBL_DESKTOP_E2E: '1',
    KPBL_DESKTOP_HOME: home,
    KPBL_DESKTOP_USER_DATA: userData,
    ...extra,
  });
}

export interface IsolatedHome {
  /** 规范化后的真实路径，可直接写入 settings.json 与 `KPBL_DESKTOP_HOME`。 */
  home: string;
  userData: string;
  /** 幂等清理临时目录；放在 `finally` 中，失败路径同样释放磁盘与 Windows 句柄。 */
  dispose: () => void;
}

/**
 * 创建隔离测试 home 并解析为真实路径。
 * Windows 的 8.3 短名与 junction 会让未规范化的临时路径与宿主回报路径不一致，
 * 因此统一经 `realpathSync.native` 规范化，清理仍指向原始 mkdtemp 目录。
 */
export function createIsolatedHome(prefix: string): IsolatedHome {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = fs.realpathSync.native(raw);
  return {
    home,
    userData: path.join(home, 'desktop-state'),
    dispose: () => fs.rmSync(raw, { recursive: true, force: true }),
  };
}

/** 写入全局 `~/.kapibala/settings.json`，自动创建父目录。 */
export function writeSettings(home: string, settings: unknown): void {
  fs.mkdirSync(path.join(home, '.kapibala'), { recursive: true });
  fs.writeFileSync(path.join(home, '.kapibala/settings.json'), JSON.stringify(settings));
}

/**
 * 返回当前用例独占的截图与测量产物目录（`test-results/<用例>/artifacts`），并确保已创建。
 *
 * 前置约束：只能在 Playwright 用例内调用；不再写入 `.workbuddy/desktop-stage-e` 这类跨用例
 * 共享路径，避免并行 worker 或重复运行时相互覆盖。产物随 `test-results` 目录被 CI 归档。
 */
export function testArtifacts(testInfo: TestInfo): string {
  const directory = testInfo.outputPath('artifacts');
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

/**
 * 正常退出 Electron 并等待 `close` 事件。
 * 先挂等待再触发 quit，避免进程同步退出时漏接事件；30 秒上限覆盖宿主收尾与日志刷盘。
 */
export async function stopDesktop(app: ElectronApplication): Promise<void> {
  const closed = app.waitForEvent('close', { timeout: 30_000 });
  await app.evaluate(({ app }) => app.quit()).catch(() => {});
  await closed;
}

export interface LocalServer {
  port: number;
  /** `http://127.0.0.1:<port>`，调用方按需拼接 `/v1` 或页面路径。 */
  baseURL: string;
  /** 幂等关闭：先断开 keep-alive 连接再等 `close` 回调，避免 Windows 上残留连接拖住收尾。 */
  close: () => Promise<void>;
}

/**
 * 启动只监听回环地址的本地 HTTP /SSE 桩服务。
 *
 * 前置约束：仅用于测试进程内的确定性夹具，不访问外网；handler 抛错时未发响应头返回 JSON 500，
 * 已发响应头则直接销毁连接，避免测试挂死在半截流上。关闭时先 `closeAllConnections()`，
 * 解决浏览器/宿主 keep-alive 连接导致 `server.close()` 长时间不回调的问题。
 */
export async function startLocalServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
): Promise<LocalServer> {
  const server = http.createServer((request, response) => {
    Promise.resolve()
      .then(() => handler(request, response))
      .catch((error: unknown) => {
        if (response.headersSent) response.destroy();
        else {
          response.writeHead(500, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { message: String(error) } }));
        }
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as { port: number }).port;
  return {
    port,
    baseURL: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
