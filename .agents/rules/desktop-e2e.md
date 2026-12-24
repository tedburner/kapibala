---
paths:
  - "packages/desktop/**"
---

# Desktop 与 E2E 领域规则

- **分层与行数边界**：遵循 `pnpm check-desktop`（主进程/预加载/渲染进程边界、主题 Token 与渲染层 450 行独立上限）。
- **E2E 反 Flaky 纪律**：Playwright 用例严禁依赖裸 `setTimeout` 或墙钟时间差等待状态变化，统一等待确定性的 DOM / IPC / 事件状态；遵循 [docs/testing.md](../../docs/testing.md) 的 Keep Bar。
- **改动必验**：
  - 常规桌面改动必跑 `pnpm verify:desktop`（含打包、类型、桌面门禁、单测与 Playwright E2E）。
  - 涉及时序、窗口生命周期或交互重构时，追加 `pnpm e2e:desktop:repeat`（连续 3 轮验证无抖动）。
- **打包态验活**：修改打包脚本、预加载或主进程启动路径时，额外核对 `packaged-e2e` 与 `pnpm try:desktop`。
