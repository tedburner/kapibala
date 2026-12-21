import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split('.').map(Number);

// 桌面包 engines 要求 Node >= 22.12（依赖 `node:sqlite` 等较新的内置模块），与 packages/desktop/package.json 保持一致。
// 不满足的运行时上这些测试连加载都会失败，最低运行时门禁（Node 20）因此只覆盖 CLI / SDK 等发布包；
// 桌面测试由 Node 24 的三平台 job 与桌面 job 全量执行。
const desktopTestsRunnable = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 12);

const fromRoot = (relativePath: string) => fileURLToPath(new URL(relativePath, import.meta.url));

export default defineConfig({
  // `apps/mobile` 独立排除在 `pnpm-workspace.yaml` 之外，CI 仅安装根工作区依赖，
  // 不会生成 `apps/mobile/node_modules`；为根 Vitest 补齐私有协议与客户端包映射，避免跨平台门禁缺包失败。
  resolve: {
    alias: [
      {
        find: /^@kiturone\/kapibala-protocol\/noise$/,
        replacement: fromRoot('./packages/protocol/src/noise/index.ts'),
      },
      {
        find: /^@kiturone\/kapibala-protocol\/remote$/,
        replacement: fromRoot('./packages/protocol/src/remote/index.ts'),
      },
      {
        find: /^@kiturone\/kapibala-protocol\/relay$/,
        replacement: fromRoot('./packages/protocol/src/relay/index.ts'),
      },
      {
        find: /^@kiturone\/kapibala-protocol$/,
        replacement: fromRoot('./packages/protocol/src/index.ts'),
      },
      {
        find: /^@kiturone\/kapibala-client$/,
        replacement: fromRoot('./packages/client/src/index.ts'),
      },
    ],
  },
  test: {
    globals: true,
    environment: 'node',
    include: [
      'packages/*/tests/**/*.test.ts',
      'scripts/tests/**/*.test.ts',
      // 远程应用（自部署 Relay）在自己的应用目录内跑协议与转发集成用例。
      'apps/*/tests/**/*.test.ts',
    ],
    // 一旦设置 exclude，Vitest 不再合并内置默认排除项，必须显式保留。
    exclude: [
      ...configDefaults.exclude,
      ...(desktopTestsRunnable ? [] : ['packages/desktop/tests/**']),
    ],
    // 单用例含真实进程、文件扫描与临时目录清理，默认 5s/10s 在并行压力下会把
    // 机器负载误判成断言失败；超时只用于兜底死锁，不是质量结论。
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // 限制并发 worker：本仓库测试大量使用临时目录与真实子进程，过量并发会引发
    // Windows 句柄竞争（ENOTEMPTY/EPERM）与 CPU 饥饿，反而降低门禁可信度。
    maxWorkers: 4,
  },
});
